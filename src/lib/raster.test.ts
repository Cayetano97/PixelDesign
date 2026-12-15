import { describe, expect, it } from 'vitest';
import { indicesToRgba } from './raster';

const MONO: ReadonlyArray<readonly [number, number, number]> = [
  [10, 10, 10],
  [242, 240, 235],
];

describe('indicesToRgba', () => {
  it('maps each index to its exact palette colour and forces opaque alpha', () => {
    const out = new Uint8ClampedArray(2 * 4);
    indicesToRgba(Uint8Array.from([0, 1]), MONO, out);
    expect(Array.from(out)).toEqual([10, 10, 10, 255, 242, 240, 235, 255]);
  });

  it('clamps an out-of-range index to the nearest palette end', () => {
    const out = new Uint8ClampedArray(3 * 4);
    indicesToRgba(Uint8Array.from([0, 5, 255]), MONO, out);
    expect(Array.from(out.subarray(4, 8))).toEqual([242, 240, 235, 255]);
    expect(Array.from(out.subarray(8, 12))).toEqual([242, 240, 235, 255]);
  });

  it('supports multi-level palettes without touching neighbours', () => {
    const gameboy: ReadonlyArray<readonly [number, number, number]> = [
      [15, 56, 15],
      [48, 98, 48],
      [139, 172, 15],
      [155, 188, 15],
    ];
    const out = new Uint8ClampedArray(4 * 4);
    indicesToRgba(Uint8Array.from([0, 1, 2, 3]), gameboy, out);
    expect(Array.from(out)).toEqual([
      15, 56, 15, 255, 48, 98, 48, 255, 139, 172, 15, 255, 155, 188, 15, 255,
    ]);
  });

  it('falls back to black when the palette is empty', () => {
    const out = new Uint8ClampedArray(4);
    indicesToRgba(Uint8Array.from([3]), [], out);
    expect(Array.from(out)).toEqual([0, 0, 0, 255]);
  });
});
