import { describe, expect, it } from 'vitest';
import { deflateSync, inflateSync } from 'node:zlib';
import { encodeIndexedPng, paletteBitDepth } from './pngEncode';
import type { DeflateFn } from './pngEncode';

// Real zlib deflate: the encoder only requires a `Uint8Array -> Promise`,
// so tests can inject node's implementation and decode the payload for real
// instead of trusting the frame structure.
const deflate: DeflateFn = async (data) => new Uint8Array(deflateSync(data));

interface Chunk {
  type: string;
  data: Uint8Array;
}

function readChunks(png: Uint8Array): Chunk[] {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks: Chunk[] = [];
  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
    const data = png.subarray(offset + 8, offset + 8 + length);
    chunks.push({ type, data });
    offset += 12 + length;
  }
  return chunks;
}

function ihdr(png: Uint8Array): {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
} {
  const chunk = readChunks(png).find((c) => c.type === 'IHDR');
  if (!chunk) throw new Error('missing IHDR');
  const view = new DataView(chunk.data.buffer, chunk.data.byteOffset, chunk.data.byteLength);
  return {
    width: view.getUint32(0),
    height: view.getUint32(4),
    bitDepth: chunk.data[8] as number,
    colorType: chunk.data[9] as number,
  };
}

function idat(png: Uint8Array): Uint8Array {
  const chunks = readChunks(png).filter((c) => c.type === 'IDAT');
  const total = chunks.reduce((sum, chunk) => sum + chunk.data.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk.data, offset);
    offset += chunk.data.length;
  }
  return new Uint8Array(inflateSync(out));
}

// Inverse of the encoder's per-row filter, proving the scanlines decode back to
// the exact packed indices the encoder intended.
function unfilter(scanlines: Uint8Array, stride: number, height: number, bpp = 1): Uint8Array[] {
  const rows: Uint8Array[] = [];
  let previous = new Uint8Array(stride);
  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = scanlines[offset] as number;
    const row = scanlines.slice(offset + 1, offset + 1 + stride);
    for (let i = 0; i < stride; i += 1) {
      const left = i >= bpp ? (row[i - bpp] as number) : 0;
      const up = previous[i] as number;
      const upLeft = i >= bpp ? (previous[i - bpp] as number) : 0;
      let value = row[i] as number;
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      row[i] = value & 0xff;
    }
    rows.push(row);
    previous = row;
    offset += stride + 1;
  }
  return rows;
}

const MONO = Uint8Array.from([10, 10, 10, 242, 240, 235]);

describe('paletteBitDepth', () => {
  it('picks the smallest legal depth', () => {
    expect(paletteBitDepth(2)).toBe(1);
    expect(paletteBitDepth(3)).toBe(4);
    expect(paletteBitDepth(16)).toBe(4);
    expect(paletteBitDepth(17)).toBe(8);
  });
});

describe('encodeIndexedPng', () => {
  it('writes a valid signature and the four required chunks in order', async () => {
    const bytes = await encodeIndexedPng(Uint8Array.from([0, 1, 1, 0]), 2, 2, MONO, deflate);
    expect(Array.from(bytes.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(readChunks(bytes).map((c) => c.type)).toEqual(['IHDR', 'PLTE', 'IDAT', 'IEND']);
  });

  it('encodes a two-colour palette at bit depth 1 with exact palette bytes', async () => {
    const indices = Uint8Array.from([0, 1, 0, 1, 1, 1, 0, 0]);
    const bytes = await encodeIndexedPng(indices, 8, 1, MONO, deflate);
    const header = ihdr(bytes);
    expect(header).toMatchObject({ width: 8, height: 1, bitDepth: 1, colorType: 3 });
    const plte = readChunks(bytes).find((c) => c.type === 'PLTE');
    expect(Array.from(plte?.data ?? [])).toEqual(Array.from(MONO));
    // Packed high-bit first: 0 1 0 1 1 1 0 0 -> 0b01011100.
    const rows = unfilter(idat(bytes), 1, 1);
    expect(Array.from(rows[0] ?? [])).toEqual([0b01011100]);
  });

  it('packs a four-colour palette at bit depth 4, high nibble first', async () => {
    const palette = Uint8Array.from([15, 56, 15, 48, 98, 48, 139, 172, 15, 155, 188, 15]);
    const indices = Uint8Array.from([0, 1, 2, 3]);
    const bytes = await encodeIndexedPng(indices, 4, 1, palette, deflate);
    expect(ihdr(bytes).bitDepth).toBe(4);
    const rows = unfilter(idat(bytes), 2, 1);
    expect(Array.from(rows[0] ?? [])).toEqual([0x01, 0x23]);
  });

  it('keeps one byte per pixel above 16 colours', async () => {
    const palette = new Uint8Array(17 * 3);
    for (let i = 0; i < 17; i += 1) {
      palette[i * 3] = i;
      palette[i * 3 + 1] = i;
      palette[i * 3 + 2] = i;
    }
    const indices = Uint8Array.from([0, 16, 3, 9]);
    const bytes = await encodeIndexedPng(indices, 4, 1, palette, deflate);
    expect(ihdr(bytes).bitDepth).toBe(8);
    const rows = unfilter(idat(bytes), 4, 1);
    expect(Array.from(rows[0] ?? [])).toEqual([0, 16, 3, 9]);
  });

  it('round-trips a multi-row raster through real deflate and the inverse filter', async () => {
    const width = 5;
    const height = 3;
    const indices = Uint8Array.from([0, 1, 1, 0, 1, 1, 0, 0, 1, 0, 0, 1, 1, 1, 0]);
    const bytes = await encodeIndexedPng(indices, width, height, MONO, deflate);
    const stride = Math.ceil(width / 8);
    const rows = unfilter(idat(bytes), stride, height);
    const recovered: number[] = [];
    for (const row of rows) {
      for (let x = 0; x < width; x += 1) {
        recovered.push(((row[0] as number) >> (7 - x)) & 1);
      }
    }
    expect(recovered).toEqual(Array.from(indices));
  });

  it('emits one filter byte per row', async () => {
    const bytes = await encodeIndexedPng(new Uint8Array(4 * 3), 4, 3, MONO, deflate);
    const scanlines = idat(bytes);
    expect(scanlines).toHaveLength((1 + 1) * 3);
    for (let row = 0; row < 3; row += 1) {
      expect(scanlines[row * 2]).toBeGreaterThanOrEqual(0);
      expect(scanlines[row * 2]).toBeLessThanOrEqual(4);
    }
  });

  it('rejects invalid dimensions, rasters, palettes and indices', async () => {
    await expect(encodeIndexedPng(new Uint8Array(0), 0, 0, MONO, deflate)).rejects.toThrow(
      /invalid dimensions/,
    );
    await expect(encodeIndexedPng(Uint8Array.from([0]), 2, 2, MONO, deflate)).rejects.toThrow(
      /index raster length/,
    );
    await expect(
      encodeIndexedPng(Uint8Array.from([0]), 1, 1, new Uint8Array(4), deflate),
    ).rejects.toThrow(/RGB triplets/);
    await expect(encodeIndexedPng(Uint8Array.from([2]), 1, 1, MONO, deflate)).rejects.toThrow(
      /outside the 2-color palette/,
    );
    await expect(
      encodeIndexedPng(Uint8Array.from([0]), 1, 1, new Uint8Array(257 * 3), deflate),
    ).rejects.toThrow(/max 256/);
  });

  it('uses the CompressionStream default when no deflate is injected', async () => {
    // Node exposes CompressionStream globally; this proves the fallback path
    // produces decodable IDAT bytes rather than relying on the test deflate.
    const bytes = await encodeIndexedPng(Uint8Array.from([0, 1, 1, 0]), 2, 2, MONO);
    const scanlines = idat(bytes);
    expect(scanlines.length).toBe(2 * 2);
  });
});
