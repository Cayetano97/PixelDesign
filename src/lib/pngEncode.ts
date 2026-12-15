// Pure PNG encoder for the dithered export: one palette index per pixel plus
// the palette's RGB triplets -> PNG bytes. No DOM access (download lives in
// pngExport.ts), so the encoder stays unit-testable under jsdom with an
// injected `deflate`.
//
// Why indexed output instead of RGBA: the artifact IS an indexed raster. A
// colour-type-3 PNG with bit depth 1 (two colours) or 4 (<= 16 colours) stores
// the dither exactly, keeps the palette bytes byte-identical, and compresses to
// a fraction of an equivalent RGB raster - a 1-bit 1200×900 render is a few KB.
//
// Row filtering picks the adaptive filter (0=None, 1=Sub, 2=Up, 3=Average,
// 4=Paeth) with the lowest zero-order entropy estimate, which beats the classic
// min-sum heuristic on dithered content (structured noise either way).

export class PngEncodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PngEncodeError';
  }
}

export type DeflateFn = (data: Uint8Array) => Promise<Uint8Array>;

// PNG palette entries are 1-based-limited: an 8-bit index covers 256 colors.
const PALETTE_MAX_COLORS = 256;

export type PaletteBitDepth = 1 | 4 | 8;

// CRC32 (PNG chunk checksums) over the standard IEEE 802.3 polynomial.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function entropyOf(candidate: Uint8Array): number {
  const hist = new Uint32Array(256);
  for (let i = 0; i < candidate.length; i += 1) hist[candidate[i]] += 1;
  const total = candidate.length;
  let bits = 0;
  for (let s = 0; s < 256; s += 1) {
    const count = hist[s];
    if (count > 0) bits += count * (Math.log(total / count) / Math.LN2);
  }
  return bits;
}

// Maps the raster row by row, choosing the adaptive filter with the lowest
// zero-order entropy estimate, and emits one filter byte + one filtered row
// per scanline.
function buildFilteredScanlines(
  width: number,
  height: number,
  bpp: number,
  fillRow: (rowIndex: number, row: Uint8Array) => void,
): Uint8Array {
  const stride = width * bpp;
  const filtered = new Uint8Array((stride + 1) * height);
  const row = new Uint8Array(stride);
  const previous = new Uint8Array(stride);
  const candidates = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  let out = 0;
  for (let y = 0; y < height; y += 1) {
    fillRow(y, row);
    let best = 0;
    let bestScore = Infinity;
    for (let f = 0; f < 5; f += 1) {
      const candidate = candidates[f];
      for (let i = 0; i < stride; i += 1) {
        const raw = row[i];
        let value: number;
        if (f === 0) {
          value = raw;
        } else {
          const left = i >= bpp ? row[i - bpp] : 0;
          const up = previous[i];
          const upLeft = i >= bpp ? previous[i - bpp] : 0;
          if (f === 1) value = raw - left;
          else if (f === 2) value = raw - up;
          else if (f === 3) value = raw - ((left + up) >> 1);
          else value = raw - paeth(left, up, upLeft);
        }
        candidate[i] = value & 0xff;
      }
      const score = entropyOf(candidate);
      if (score < bestScore) {
        bestScore = score;
        best = f;
      }
    }
    filtered[out] = best;
    filtered.set(candidates[best], out + 1);
    out += stride + 1;
    previous.set(row);
  }
  return filtered;
}

async function collectStream(readable: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

// CompressionStream('deflate') emits zlib/RFC1950, exactly what IDAT needs.
// Level-9 path lives in pngDeflateLevel9.ts (fflate, dynamic import from
// pngExport.ts so it stays out of the main bundle); this default stays as the
// fallback when the level-9 chunk cannot load.
export async function compressionStreamDeflate(data: Uint8Array): Promise<Uint8Array> {
  const ctor = (globalThis as typeof globalThis & { CompressionStream?: typeof CompressionStream })
    .CompressionStream;
  if (typeof ctor !== 'function') {
    throw new PngEncodeError('CompressionStream is unavailable; pass an explicit deflate');
  }
  const stream = new ctor('deflate');
  // Start draining before writing: deflate streams apply backpressure.
  const collected = collectStream(stream.readable);
  const writer = stream.writable.getWriter();
  await writer.write(data as Uint8Array<ArrayBuffer>);
  await writer.close();
  return collected;
}

// Writes one chunk (length + type + data + CRC) at `offset`; returns the next
// offset.
function writeChunk(target: Uint8Array, offset: number, type: string, data: Uint8Array): number {
  const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
  view.setUint32(offset, data.length);
  for (let i = 0; i < 4; i += 1) target[offset + 4 + i] = type.charCodeAt(i);
  target.set(data, offset + 8);
  view.setUint32(
    offset + 8 + data.length,
    crc32(target.subarray(offset + 4, offset + 8 + data.length)),
  );
  return offset + 12 + data.length;
}

// Minimum spec-compliant bit depth for an indexed palette: 1-bit holds
// <= 2 colors, 4-bit holds <= 16, otherwise 8-bit.
export function paletteBitDepth(paletteSize: number): PaletteBitDepth {
  if (paletteSize <= 2) return 1;
  if (paletteSize <= 16) return 4;
  return 8;
}

// Assembles signature + IHDR + PLTE + IDAT + IEND for a colour-type-3 image.
function assembleIndexedPng(
  width: number,
  height: number,
  palette: Uint8Array,
  compressed: Uint8Array,
  bitDepth: PaletteBitDepth,
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = bitDepth;
  ihdr[9] = 3; // colour type: indexed
  ihdr[10] = 0; // compression method: deflate
  ihdr[11] = 0; // filter method: adaptive per row
  ihdr[12] = 0; // interlace: none

  const total = 8 + (12 + ihdr.length) + (12 + palette.length) + (12 + compressed.length) + 12;
  const png = new Uint8Array(total);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  let offset = 8;
  offset = writeChunk(png, offset, 'IHDR', ihdr);
  offset = writeChunk(png, offset, 'PLTE', palette);
  offset = writeChunk(png, offset, 'IDAT', compressed);
  offset = writeChunk(png, offset, 'IEND', new Uint8Array(0));
  if (offset !== total) throw new PngEncodeError(`png assembly mismatch: ${offset} != ${total}`);
  return png;
}

// Packs palette indices into the PNG scanline layout (high-bit first for
// 1-bit, high-nibble first for 4-bit, one byte each for 8-bit). Trailing
// padding bits stay zero.
function packRow(
  row: Uint8Array,
  indices: Uint8Array,
  rowStart: number,
  width: number,
  bitDepth: PaletteBitDepth,
): void {
  row.fill(0);
  if (bitDepth === 8) {
    for (let x = 0; x < width; x += 1) row[x] = indices[rowStart + x] as number;
    return;
  }
  if (bitDepth === 4) {
    for (let x = 0; x < width; x += 1) {
      const index = indices[rowStart + x] as number;
      const bytePos = x >> 1;
      if ((x & 1) === 0) row[bytePos] = (index & 0x0f) << 4;
      else row[bytePos] = (row[bytePos] as number) | (index & 0x0f);
    }
    return;
  }
  for (let x = 0; x < width; x += 1) {
    if ((indices[rowStart + x] as number) & 0x01) {
      row[x >> 3] = (row[x >> 3] as number) | (1 << (7 - (x & 7)));
    }
  }
}

// Indexed PNG: `palette` is RGB triplets (dark -> light, exactly the colours
// the preview paints), `indices` is one entry per pixel, row-major.
export async function encodeIndexedPng(
  indices: Uint8Array,
  width: number,
  height: number,
  palette: Uint8Array,
  deflate?: DeflateFn,
): Promise<Uint8Array> {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new PngEncodeError(`invalid dimensions: ${width}x${height}`);
  }
  if (indices.length !== width * height) {
    throw new PngEncodeError(`index raster length ${indices.length} != ${width}x${height}`);
  }
  if (palette.length === 0 || palette.length % 3 !== 0) {
    throw new PngEncodeError(`palette must be RGB triplets, got ${palette.length} bytes`);
  }
  const colorCount = palette.length / 3;
  if (colorCount > PALETTE_MAX_COLORS) {
    throw new PngEncodeError(`palette holds ${colorCount} colors (max ${PALETTE_MAX_COLORS})`);
  }
  for (let i = 0; i < indices.length; i += 1) {
    if ((indices[i] as number) >= colorCount) {
      throw new PngEncodeError(
        `index ${indices[i]} at ${i} is outside the ${colorCount}-color palette`,
      );
    }
  }
  const bitDepth = paletteBitDepth(colorCount);
  const packedStride = Math.ceil((width * bitDepth) / 8);
  const filtered = buildFilteredScanlines(packedStride, height, 1, (rowIndex, row) => {
    packRow(row, indices, rowIndex * width, width, bitDepth);
  });
  const compress = deflate ?? compressionStreamDeflate;
  return assembleIndexedPng(width, height, palette, await compress(filtered), bitDepth);
}
