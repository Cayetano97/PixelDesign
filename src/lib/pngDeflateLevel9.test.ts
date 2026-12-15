import { deflateSync, inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { deflateLevel9 } from './pngDeflateLevel9';
import { encodeIndexedPng } from './pngEncode';

// Baseline: zlib level 6, the neighborhood CompressionStream('deflate')
// compresses in (~zlib default). The benchmark asserts the level-9 path never
// loses to it on real encoder output.

const level6 = (data: Uint8Array): Promise<Uint8Array> =>
  Promise.resolve(new Uint8Array(deflateSync(data, { level: 6 })));

// Realistic 1-bit dithered raster: Bayer-patterned tone bands plus hard-edged
// shapes, which is exactly what the dither pipeline feeds IDAT.
function realisticDitherRaster(width: number, height: number): Uint8Array {
  const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
  const indices = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const band = Math.floor((x / width) * 6) / 6;
      const threshold = (BAYER[(y & 3) * 4 + (x & 3)] as number) / 16;
      const shape = x % 24 < 9 && y % 24 < 16 ? 0.95 : band;
      indices[y * width + x] = shape > threshold ? 1 : 0;
    }
  }
  return indices;
}

// Captures the exact filtered scanlines the encoder feeds IDAT by injecting a
// recording deflate through the kept seam (returns empty bytes; the PNG
// assembly is discarded, only the input is kept).
async function captureFilteredScanlines(
  indices: Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array> {
  let captured: Uint8Array | undefined;
  await encodeIndexedPng(
    indices,
    width,
    height,
    Uint8Array.from([10, 10, 10, 242, 240, 235]),
    (data) => {
      captured = data;
      return Promise.resolve(new Uint8Array(0));
    },
  );
  if (!captured) throw new Error('no scanlines captured');
  return captured;
}

describe('deflateLevel9', () => {
  it('emits valid zlib that inflates back to the input', async () => {
    const raw = new Uint8Array([1, 2, 3, 1, 2, 3, 1, 2, 3, 10, 10, 10]);
    const compressed = await deflateLevel9(raw);
    // CMF 0x78: deflate with a 32K window (zlib wrapper, not raw deflate).
    expect(compressed[0]).toBe(0x78);
    expect(new Uint8Array(inflateSync(compressed))).toEqual(raw);
  });

  it('benchmark: beats the level-6 default on real filtered scanlines', async () => {
    // Export-scale fixture on purpose: on a trivially small raster the fixed
    // overhead of the level-9 matcher dominates.
    const width = 1280;
    const height = 640;
    const filtered = await captureFilteredScanlines(
      realisticDitherRaster(width, height),
      width,
      height,
    );
    // Two-colour palette -> 1-bit packed: ceil(1280 / 8) = 160 bytes per row
    // plus one filter byte.
    expect(filtered.length).toBe((160 + 1) * height);
    const [l9, l6] = await Promise.all([deflateLevel9(filtered), level6(filtered)]);
    expect(new Uint8Array(inflateSync(l9))).toEqual(filtered);
    expect(l9.length).toBeLessThanOrEqual(l6.length);
  });

  it('integrates with encodeIndexedPng into a valid, smaller-or-equal PNG', async () => {
    const width = 64;
    const height = 32;
    const indices = realisticDitherRaster(width, height);
    const palette = Uint8Array.from([10, 10, 10, 242, 240, 235]);
    const [png9, png6] = await Promise.all([
      encodeIndexedPng(indices, width, height, palette, deflateLevel9),
      encodeIndexedPng(indices, width, height, palette, level6),
    ]);
    for (const png of [png9, png6]) {
      expect(Array.from(png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    }
    expect(png9.length).toBeLessThanOrEqual(png6.length);
  });
});
