import { describe, expect, it } from 'vitest';
import { encodeDitherPng, framePaletteBytes, resolveLevel9Deflate } from './pngExport';
import type { ConvertFrame } from './dither';

function frame(indices: number[], width: number, height: number): ConvertFrame {
  return { width, height, levels: 2, indices: Uint8Array.from(indices) };
}

function ihdr(bytes: Uint8Array): { width: number; height: number; bitDepth: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Signature (8) + length (4) + 'IHDR' (4) -> fields at 16.
  return { width: view.getUint32(16), height: view.getUint32(20), bitDepth: bytes[24] as number };
}

describe('framePaletteBytes', () => {
  it('serialises the fixed palette as exact RGB triplets', () => {
    expect(Array.from(framePaletteBytes(frame([0], 1, 1), 'mono'))).toEqual([
      10, 10, 10, 242, 240, 235,
    ]);
    expect(Array.from(framePaletteBytes(frame([0], 1, 1), 'gameboy'))).toEqual([
      15, 56, 15, 48, 98, 48, 139, 172, 15, 155, 188, 15,
    ]);
  });

  it('exports the adaptive palette the frame carries, not the fixed one', () => {
    const adaptive: ConvertFrame = {
      width: 1,
      height: 1,
      levels: 3,
      indices: Uint8Array.from([2]),
      palette: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9]),
    };
    expect(Array.from(framePaletteBytes(adaptive, 'mono'))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});

describe('encodeDitherPng', () => {
  it('encodes the frame natively, one dot per pixel', async () => {
    const bytes = await encodeDitherPng(frame([0, 1, 1, 0], 2, 2), 'mono');
    expect(Array.from(bytes.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(ihdr(bytes)).toMatchObject({ width: 2, height: 2, bitDepth: 1 });
  });

  it('keeps print-size rasters at their native dimensions', async () => {
    const indices = new Uint8Array(1200 * 900).fill(1);
    const bytes = await encodeDitherPng({ width: 1200, height: 900, levels: 2, indices }, 'mono');
    expect(ihdr(bytes)).toMatchObject({ width: 1200, height: 900, bitDepth: 1 });
    // 1-bit packing: 150 bytes per row + filter byte, compressed.
    expect(bytes.length).toBeLessThan(1200 * 900);
  });

  it('falls back to CompressionStream when the level-9 deflate throws', async () => {
    const failing = async (): Promise<Uint8Array> => {
      throw new Error('fflate chunk failed');
    };
    const bytes = await encodeDitherPng(frame([0, 1, 1, 0], 2, 2), 'mono', failing);
    expect(Array.from(bytes.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  });
});

describe('resolveLevel9Deflate', () => {
  it('returns the loader result when the chunk resolves', async () => {
    const deflate = async (data: Uint8Array): Promise<Uint8Array> => data;
    const resolved = await resolveLevel9Deflate(async () => ({ deflateLevel9: deflate }));
    expect(resolved).toBe(deflate);
  });

  it('returns undefined when the chunk cannot load', async () => {
    const resolved = await resolveLevel9Deflate(async () => {
      throw new Error('chunk unavailable');
    });
    expect(resolved).toBeUndefined();
  });
});
