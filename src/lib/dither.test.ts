import { describe, expect, it } from 'vitest';
import {
  BLUE_NOISE_64,
  BLUE_NOISE_SIZE,
  DIFFUSION_KERNELS,
  DITHER_ALGORITHMS,
  adaptivePalette,
  applySobel,
  bayerThresholds,
  computeRows,
  ditherFrame,
  isDitherAlgorithm,
  isEdgeKind,
  nearestColorLut,
  perceptualLuminance,
  quantizeGrid,
  sampleLuminance,
  sampleRgb,
} from './dither';

// Flat luminance grids make tone behaviour measurable: the mean of a dithered
// 0..levels-1 index grid, divided by (levels-1), is the tone the pattern
// reproduces.
function flat(width: number, height: number, value: number): Float32Array {
  return new Float32Array(width * height).fill(value);
}

function meanIndexOf(grid: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < grid.length; i += 1) sum += grid[i] as number;
  return sum / grid.length;
}

// RGBA buffer helper: one flat gray value per pixel.
function grayPixels(width: number, height: number, value: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = value;
    data[i * 4 + 1] = value;
    data[i * 4 + 2] = value;
    data[i * 4 + 3] = 255;
  }
  return { width, height, data };
}

describe('guards', () => {
  it('accepts exactly the documented algorithms', () => {
    expect(DITHER_ALGORITHMS).toEqual([
      'floyd',
      'atkinson',
      'stucki',
      'sierra',
      'burkes',
      'jjn',
      'bayer4',
      'bayer8',
      'bluenoise',
      'halftone',
      'threshold',
    ]);
    for (const algorithm of DITHER_ALGORITHMS) expect(isDitherAlgorithm(algorithm)).toBe(true);
    expect(isDitherAlgorithm('bayer')).toBe(false);
    expect(isDitherAlgorithm('off')).toBe(false);
    expect(isDitherAlgorithm(undefined)).toBe(false);
  });

  it('accepts only off/sobel edges', () => {
    expect(isEdgeKind('off')).toBe(true);
    expect(isEdgeKind('sobel')).toBe(true);
    expect(isEdgeKind('laplacian')).toBe(false);
  });
});

describe('computeRows', () => {
  it('derives square-pixel rows from the source aspect', () => {
    expect(computeRows(1000, 500, 100)).toBe(50);
    expect(computeRows(500, 1000, 100)).toBe(200);
    expect(computeRows(1000, 1000, 100)).toBe(100);
  });

  it('never returns zero or throws on invalid input', () => {
    expect(computeRows(0, 0, 100)).toBe(1);
    expect(computeRows(-5, 10, 100)).toBe(1);
    expect(computeRows(100, 100, 0)).toBe(1);
  });
});

describe('perceptualLuminance', () => {
  it('maps black and white to the ends and keeps grays in the middle', () => {
    expect(perceptualLuminance(0, 0, 0)).toBeCloseTo(0, 5);
    expect(perceptualLuminance(255, 255, 255)).toBeCloseTo(1, 4);
    const mid = perceptualLuminance(128, 128, 128);
    expect(mid).toBeGreaterThan(0.45);
    expect(mid).toBeLessThan(0.55);
  });

  it('weights channels by Rec.709', () => {
    expect(perceptualLuminance(255, 0, 0)).toBeLessThan(perceptualLuminance(0, 255, 0));
    expect(perceptualLuminance(0, 0, 255)).toBeLessThan(perceptualLuminance(255, 0, 0));
  });

  it('clamps out-of-range channels instead of wrapping', () => {
    expect(perceptualLuminance(-20, -20, -20)).toBeCloseTo(0, 5);
    expect(perceptualLuminance(300, 300, 300)).toBeCloseTo(1, 4);
  });
});

describe('sampleLuminance', () => {
  it('reads one sample per output pixel when the buffer matches the grid', () => {
    const buffer = grayPixels(2, 2, 128);
    const lums = sampleLuminance(buffer, 2, 2);
    expect(lums).toHaveLength(4);
    for (const value of lums) expect(value).toBeCloseTo(perceptualLuminance(128, 128, 128), 5);
  });

  it('averages each cell when the buffer is larger than the grid', () => {
    // 2x2 buffer of black/white halves -> 1x1 grid averages to perceptual mid.
    const buffer = {
      width: 2,
      height: 2,
      data: new Uint8ClampedArray([
        0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255,
      ]),
    };
    const [value] = sampleLuminance(buffer, 1, 1);
    expect(value).toBeCloseTo(0.5, 2);
  });
});

describe('ordered matrices', () => {
  it('builds the canonical Bayer 4x4 layout with centred thresholds', () => {
    const matrix = bayerThresholds(4);
    expect(matrix).toHaveLength(16);
    // Classic Bayer 4x4 ranks: 0 8 2 10 / 12 4 14 6 / 3 11 1 9 / 15 7 13 5.
    const expected = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
    expected.forEach((rank, index) => {
      expect(matrix[index]).toBeCloseTo((rank + 0.5) / 16, 6);
    });
  });

  it('keeps every threshold inside (0, 1) with a mean of exactly 0.5', () => {
    for (const size of [4, 8] as const) {
      const matrix = bayerThresholds(size);
      let sum = 0;
      for (const value of matrix) {
        expect(value).toBeGreaterThan(0);
        expect(value).toBeLessThan(1);
        sum += value;
      }
      expect(sum / matrix.length).toBeCloseTo(0.5, 6);
    }
  });

  it('embeds a valid 64x64 blue-noise rank permutation', () => {
    expect(BLUE_NOISE_64).toHaveLength(BLUE_NOISE_SIZE * BLUE_NOISE_SIZE);
    const unique = new Set(BLUE_NOISE_64);
    expect(unique.size).toBe(BLUE_NOISE_SIZE * BLUE_NOISE_SIZE);
    expect(Math.min(...BLUE_NOISE_64)).toBe(0);
    expect(Math.max(...BLUE_NOISE_64)).toBe(BLUE_NOISE_SIZE * BLUE_NOISE_SIZE - 1);
  });
});

describe('threshold quantisation', () => {
  it('snaps to the nearest of N uniform levels', () => {
    const grid = Float32Array.from([0, 0.2, 0.4, 0.6, 0.8, 1]);
    expect(Array.from(quantizeGrid(grid, 6, 1, 2, 'threshold'))).toEqual([0, 0, 0, 1, 1, 1]);
    expect(Array.from(quantizeGrid(grid, 6, 1, 4, 'threshold'))).toEqual([0, 1, 1, 2, 2, 3]);
  });

  it('clamps out-of-range luminance instead of overflowing the palette', () => {
    const grid = Float32Array.from([-1, 2]);
    expect(Array.from(quantizeGrid(grid, 2, 1, 3, 'threshold'))).toEqual([0, 2]);
  });
});

describe('ordered dithering', () => {
  it('reproduces a flat tone in the average for every ordered algorithm', () => {
    for (const algorithm of ['bayer4', 'bayer8', 'bluenoise'] as const) {
      // 64x64 covers whole tiles of 4/8/64, so the tone is exact.
      const grid = flat(64, 64, 0.5);
      const out = quantizeGrid(grid, 64, 64, 2, algorithm);
      expect(Math.abs(meanIndexOf(out) - 0.5)).toBeLessThan(0.001);
    }
  });

  it('reproduces mid-tone for palettes with more levels', () => {
    const out = quantizeGrid(flat(64, 64, 0.5), 64, 64, 4, 'bayer4');
    expect(Math.abs(meanIndexOf(out) / 3 - 0.5)).toBeLessThan(0.001);
  });

  it('pins the extremes', () => {
    for (const algorithm of ['bayer4', 'bayer8', 'bluenoise'] as const) {
      expect(
        Array.from(quantizeGrid(flat(4, 4, 0), 4, 4, 4, algorithm)).every((v) => v === 0),
      ).toBe(true);
      expect(
        Array.from(quantizeGrid(flat(4, 4, 1), 4, 4, 4, algorithm)).every((v) => v === 3),
      ).toBe(true);
    }
  });

  it('uses a different pattern per ordered algorithm', () => {
    const grid = flat(16, 16, 0.5);
    const bayer = Array.from(quantizeGrid(grid, 16, 16, 2, 'bayer8'));
    const noise = Array.from(quantizeGrid(grid, 16, 16, 2, 'bluenoise'));
    expect(bayer).not.toEqual(noise);
  });
});

describe('error diffusion', () => {
  it('keeps the documented kernel weights', () => {
    const sum = (taps: readonly { weight: number }[]) =>
      taps.reduce((total, tap) => total + tap.weight, 0);
    expect(DIFFUSION_KERNELS.floyd.divisor).toBe(16);
    expect(sum(DIFFUSION_KERNELS.floyd.taps)).toBe(16);
    expect(DIFFUSION_KERNELS.atkinson.divisor).toBe(8);
    // Atkinson deliberately diffuses only 6/8 of the error.
    expect(sum(DIFFUSION_KERNELS.atkinson.taps)).toBe(6);
    expect(DIFFUSION_KERNELS.stucki.divisor).toBe(42);
    expect(sum(DIFFUSION_KERNELS.stucki.taps)).toBe(42);
    expect(DIFFUSION_KERNELS.sierra.divisor).toBe(32);
    expect(sum(DIFFUSION_KERNELS.sierra.taps)).toBe(32);
    expect(DIFFUSION_KERNELS.burkes.divisor).toBe(32);
    expect(sum(DIFFUSION_KERNELS.burkes.taps)).toBe(32);
    expect(DIFFUSION_KERNELS.jjn.divisor).toBe(48);
    expect(sum(DIFFUSION_KERNELS.jjn.taps)).toBe(48);
  });

  it('keeps every wide kernel tone-faithful and palette-bounded', () => {
    for (const algorithm of ['sierra', 'burkes', 'jjn'] as const) {
      const tone = 0.42;
      const out = quantizeGrid(flat(64, 64, tone), 64, 64, 2, algorithm);
      expect(Math.abs(meanIndexOf(out) - tone)).toBeLessThan(0.03);
      for (const value of out) expect(value === 0 || value === 1).toBe(true);
    }
  });

  it('propagates the residual along the row (deterministic first row)', () => {
    // 1x4 flat 0.5 with Floyd-Steinberg: the 7/16 tap makes the sequence
    // 1 -> 0 -> 1 -> 0 instead of a naive 0/1 alternation from the start.
    const out = quantizeGrid(flat(4, 1, 0.5), 4, 1, 2, 'floyd');
    expect(Array.from(out)).toEqual([1, 0, 1, 0]);
  });

  it('reproduces tone faithfully across the range', () => {
    for (const tone of [0.2, 0.35, 0.5, 0.65, 0.8]) {
      const out = quantizeGrid(flat(64, 64, tone), 64, 64, 2, 'floyd');
      expect(Math.abs(meanIndexOf(out) - tone)).toBeLessThan(0.02);
    }
    for (const tone of [0.2, 0.5, 0.75]) {
      const out = quantizeGrid(flat(64, 64, tone), 64, 64, 2, 'stucki');
      expect(Math.abs(meanIndexOf(out) - tone)).toBeLessThan(0.02);
    }
  });

  it('expands contrast with Atkinson, as the classic-Mac kernel documents', () => {
    // Only 6/8 of the error is diffused, so dark tones stay darker and light
    // tones stay lighter: measured 0.25 -> ~0.17 and 0.75 -> ~0.83.
    const dark = meanIndexOf(quantizeGrid(flat(64, 64, 0.25), 64, 64, 2, 'atkinson'));
    const light = meanIndexOf(quantizeGrid(flat(64, 64, 0.75), 64, 64, 2, 'atkinson'));
    expect(dark).toBeLessThan(0.25 - 0.04);
    expect(light).toBeGreaterThan(0.75 + 0.04);
    // Floyd-Steinberg, by contrast, holds both tones.
    expect(
      Math.abs(meanIndexOf(quantizeGrid(flat(64, 64, 0.25), 64, 64, 2, 'floyd')) - 0.25),
    ).toBeLessThan(0.02);
    expect(
      Math.abs(meanIndexOf(quantizeGrid(flat(64, 64, 0.75), 64, 64, 2, 'floyd')) - 0.75),
    ).toBeLessThan(0.02);
  });

  it('pins the extremes', () => {
    for (const algorithm of ['floyd', 'atkinson', 'stucki', 'sierra', 'burkes', 'jjn'] as const) {
      expect(
        Array.from(quantizeGrid(flat(8, 8, 0), 8, 8, 2, algorithm)).every((v) => v === 0),
      ).toBe(true);
      expect(
        Array.from(quantizeGrid(flat(8, 8, 1), 8, 8, 2, algorithm)).every((v) => v === 1),
      ).toBe(true);
    }
  });

  it('stays inside the palette for multi-level palettes', () => {
    const out = quantizeGrid(flat(32, 32, 0.5), 32, 32, 4, 'stucki');
    for (const value of out) expect(value).toBeGreaterThanOrEqual(0);
    for (const value of out) expect(value).toBeLessThanOrEqual(3);
  });
});

describe('sobel edge pre-pass', () => {
  it('leaves a flat field untouched', () => {
    const grid = flat(8, 8, 0.5);
    const out = applySobel(grid, 8, 8);
    expect(Array.from(out)).toEqual(Array.from(grid));
  });

  it('darkens a hard vertical edge', () => {
    const width = 8;
    const height = 4;
    const grid = new Float32Array(width * height);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) grid[y * width + x] = x < width / 2 ? 0.2 : 0.8;
    }
    const out = applySobel(grid, width, height);
    // Boundary columns (3 and 4) darken; flat interiors keep their value.
    expect(out[0 * width + 3]).toBeLessThan(0.2);
    expect(out[0 * width + 4]).toBeLessThan(0.8);
    expect(out[0 * width + 0]).toBeCloseTo(0.2, 5);
    expect(out[0 * width + 7]).toBeCloseTo(0.8, 5);
  });
});

describe('ditherFrame', () => {
  it('produces a full-coverage index grid with the requested shape', () => {
    const frame = ditherFrame(grayPixels(4, 4, 128), {
      width: 4,
      height: 4,
      levels: 2,
      algorithm: 'floyd',
    });
    expect(frame.width).toBe(4);
    expect(frame.height).toBe(4);
    expect(frame.levels).toBe(2);
    expect(frame.indices).toHaveLength(16);
    for (const value of frame.indices) expect(value === 0 || value === 1).toBe(true);
  });

  it('maps a black/white quadrant split into the same quadrants', () => {
    const width = 2;
    const height = 2;
    const data = new Uint8ClampedArray(width * height * 4);
    const paint = (index: number, value: number): void => {
      data[index * 4] = value;
      data[index * 4 + 1] = value;
      data[index * 4 + 2] = value;
      data[index * 4 + 3] = 255;
    };
    paint(0, 0);
    paint(1, 255);
    paint(2, 0);
    paint(3, 255);
    const frame = ditherFrame(
      { width, height, data },
      { width, height, levels: 2, algorithm: 'threshold' },
    );
    expect(Array.from(frame.indices)).toEqual([0, 1, 0, 1]);
  });

  it('defaults an unknown algorithm to Floyd-Steinberg and unknown edge to off', () => {
    const options = {
      width: 2,
      height: 2,
      levels: 2,
      algorithm: 'nope',
      edge: 'nope',
    } as unknown as Parameters<typeof ditherFrame>[1];
    const frame = ditherFrame(grayPixels(2, 2, 128), options);
    const expected = ditherFrame(grayPixels(2, 2, 128), {
      width: 2,
      height: 2,
      levels: 2,
      algorithm: 'floyd',
    });
    expect(Array.from(frame.indices)).toEqual(Array.from(expected.indices));
  });

  it('rejects an output larger than the pixel budget before allocating', () => {
    expect(() =>
      ditherFrame(grayPixels(2, 2, 128), {
        width: 4097,
        height: 4096,
        levels: 2,
        algorithm: 'floyd',
      }),
    ).toThrow(RangeError);
  });

  it('handles a print-resolution raster (1200 x 1200 dots)', () => {
    const width = 1200;
    const height = 1200;
    const frame = ditherFrame(grayPixels(2, 2, 128), {
      width,
      height,
      levels: 2,
      algorithm: 'bayer8',
    });
    expect(frame.width).toBe(width);
    expect(frame.height).toBe(height);
    expect(frame.indices).toHaveLength(width * height);
    // Both levels appear across 1.44M dots, and nothing leaves the palette.
    const used = new Set(frame.indices);
    expect([...used].sort()).toEqual([0, 1]);
  });

  it('reports monotonic row progress that ends on the total', () => {
    const events: { phase: string; done: number; total: number }[] = [];
    ditherFrame(grayPixels(8, 8, 128), {
      width: 8,
      height: 8,
      levels: 2,
      algorithm: 'floyd',
      onProgress: (info) => events.push(info),
    });
    expect(events.length).toBeGreaterThan(0);
    const total = events[events.length - 1]?.total;
    expect(total).toBe(16); // sample rows + quantize rows
    expect(events[events.length - 1]?.done).toBe(total);
    expect(events[events.length - 1]?.phase).toBe('quantize');
    let previous = 0;
    for (const event of events) {
      expect(event.done).toBeGreaterThan(previous);
      previous = event.done;
    }
  });

  it('adds a third pass to the progress total when sobel is on', () => {
    const totals = new Set<number>();
    ditherFrame(grayPixels(8, 8, 128), {
      width: 8,
      height: 8,
      levels: 2,
      algorithm: 'floyd',
      edge: 'sobel',
      onProgress: (info) => totals.add(info.total),
    });
    expect([...totals]).toEqual([24]);
  });
});

// ---------------------------------------------------------------------------
// Adaptive colour path
// ---------------------------------------------------------------------------

// RGBA helper: `paint(x, y)` returns the source colour of that pixel.
function rgbPixels(
  width: number,
  height: number,
  paint: (x: number, y: number) => readonly [number, number, number],
) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = paint(x, y);
      const o = (y * width + x) * 4;
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = 255;
    }
  }
  return { width, height, data };
}

function meanRgb(indices: Uint8Array, palette: Uint8Array): [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  for (let i = 0; i < indices.length; i += 1) {
    const p = (indices[i] as number) * 3;
    r += palette[p] as number;
    g += palette[p + 1] as number;
    b += palette[p + 2] as number;
  }
  const n = indices.length || 1;
  return [r / n, g / n, b / n];
}

describe('color sampling', () => {
  it('strips alpha 1:1 on the normal path', () => {
    const pixels = rgbPixels(2, 1, (x) => (x === 0 ? [10, 20, 30] : [200, 100, 50]));
    expect(Array.from(sampleRgb(pixels, 2, 1))).toEqual([10, 20, 30, 200, 100, 50]);
  });

  it('bin-averages the source when the proxy is larger than the target', () => {
    const pixels = rgbPixels(4, 2, (x) => (x < 2 ? [0, 0, 0] : [100, 200, 40]));
    // Each output cell covers a 2×2 block: one pure black, one pure colour.
    expect(Array.from(sampleRgb(pixels, 2, 1))).toEqual([0, 0, 0, 100, 200, 40]);
  });
});

describe('adaptive palette', () => {
  it('keeps a flat source colour as its own ink', () => {
    const pixels = rgbPixels(16, 16, () => [210, 120, 90]);
    const rgb = sampleRgb(pixels, 16, 16);
    const palette = adaptivePalette(rgb, 16 * 16, 32);
    const colors = Array.from({ length: palette.length / 3 }, (_, i) => [
      palette[i * 3],
      palette[i * 3 + 1],
      palette[i * 3 + 2],
    ]);
    expect(colors).toContainEqual([210, 120, 90]);
    // A flat source still gets a second ink so diffusion has somewhere to go.
    expect(colors.length).toBe(2);
  });

  it('returns at most the requested count and orders dark to light', () => {
    const pixels = rgbPixels(64, 64, (x, y) => [(x * 4) % 256, (y * 4) % 256, ((x + y) * 2) % 256]);
    const rgb = sampleRgb(pixels, 64, 64);
    const palette = adaptivePalette(rgb, 64 * 64, 16);
    expect(palette.length / 3).toBeLessThanOrEqual(16);
    expect(palette.length / 3).toBeGreaterThanOrEqual(2);
    const lumas = Array.from({ length: palette.length / 3 }, (_, i) => {
      const o = i * 3;
      return (
        0.2126 * (palette[o] as number) +
        0.7152 * (palette[o + 1] as number) +
        0.0722 * (palette[o + 2] as number)
      );
    });
    for (let i = 1; i < lumas.length; i += 1) {
      expect(lumas[i] as number).toBeGreaterThanOrEqual(lumas[i - 1] as number);
    }
  });

  it('clamps the request into the 2..256 window', () => {
    const rgb = sampleRgb(
      rgbPixels(4, 4, (x) => [x * 60, 40, 200]),
      4,
      4,
    );
    expect(adaptivePalette(rgb, 16, 1).length / 3).toBe(2);
    expect(adaptivePalette(rgb, 16, 9999).length / 3).toBeLessThanOrEqual(256);
  });

  it('builds a LUT that resolves exact palette colours to themselves', () => {
    const palette = Uint8Array.from([0, 0, 0, 255, 255, 255, 200, 40, 40]);
    const lut = nearestColorLut(palette);
    // 5-bit cell centres: 0->4, 252->252, 200->196, 40->36.
    expect(lut[0]).toBe(0);
    expect(lut[(31 << 10) | (31 << 5) | 31]).toBe(1);
    expect(lut[(24 << 10) | (4 << 5) | 4]).toBe(2);
  });

  it('keeps the exact dominant inks for the duotone screen', () => {
    // A vivid sky fills most of the frame; white clouds are the bright tenth.
    const huts = rgbPixels(40, 40, (x, y) => {
      if (x > 30 && y < 8) return [250, 250, 252];
      return [38, 76, 221];
    });
    const rgb = sampleRgb(huts, 40, 40);
    const palette = adaptivePalette(rgb, 40 * 40, 2);
    const colors = Array.from({ length: palette.length / 3 }, (_, i) => [
      palette[i * 3],
      palette[i * 3 + 1],
      palette[i * 3 + 2],
    ]);
    expect(colors).toHaveLength(2);
    expect(colors).toContainEqual([38, 76, 221]);
    expect(colors[1]).toEqual([250, 250, 252]);
  });
});

describe('adaptive color dithering', () => {
  const photo = rgbPixels(64, 64, (x, y) => {
    // Broad flat regions with a smooth gradient across them, like flat art.
    if (y < 24) return [226, 168, 150];
    if (y < 40) return [40, 44, 58];
    const t = x / 63;
    return [Math.round(90 + t * 140), Math.round(40 + t * 60), Math.round(60 + t * 30)];
  });

  it('returns a palette that matches the frame level count, and only valid indices', () => {
    const frame = ditherFrame(photo, {
      width: 64,
      height: 64,
      levels: 32,
      colors: 32,
      algorithm: 'floyd',
    });
    expect(frame.palette).toBeDefined();
    const palette = frame.palette as Uint8Array;
    expect(palette.length % 3).toBe(0);
    expect(frame.levels).toBe(palette.length / 3);
    expect(frame.levels).toBeGreaterThan(1);
    expect(frame.levels).toBeLessThanOrEqual(32);
    for (const index of frame.indices) expect(index).toBeLessThan(frame.levels);
    // No luminance-mode palette leaks into the colour frame.
    expect(frame.palette).toHaveLength(frame.levels * 3);
  });

  it('preserves the average colour of a flat region (with dither error)', () => {
    const flat = rgbPixels(32, 32, () => [226, 168, 150]);
    const frame = ditherFrame(flat, {
      width: 32,
      height: 32,
      levels: 16,
      colors: 16,
      algorithm: 'floyd',
    });
    const [r, g, b] = meanRgb(frame.indices, frame.palette as Uint8Array);
    expect(Math.abs(r - 226)).toBeLessThan(6);
    expect(Math.abs(g - 168)).toBeLessThan(6);
    expect(Math.abs(b - 150)).toBeLessThan(6);
  });

  it('keeps hue instead of collapsing to gray (unlike the mono path)', () => {
    const red = rgbPixels(32, 32, () => [220, 60, 50]);
    const colorFrame = ditherFrame(red, {
      width: 32,
      height: 32,
      levels: 8,
      colors: 8,
      algorithm: 'floyd',
    });
    const [r, g, b] = meanRgb(colorFrame.indices, colorFrame.palette as Uint8Array);
    expect(r).toBeGreaterThan(g + 120);
    expect(r).toBeGreaterThan(b + 120);

    const monoFrame = ditherFrame(red, {
      width: 32,
      height: 32,
      levels: 2,
      algorithm: 'floyd',
    });
    expect(monoFrame.palette).toBeUndefined();
    // The luminance path keeps its 1-bit identity: only the two ink indices.
    expect(new Set(monoFrame.indices).size).toBeLessThanOrEqual(2);
  });

  it('is deterministic and honours every algorithm family', () => {
    const options = {
      width: 48,
      height: 48,
      levels: 24,
      colors: 24,
      algorithm: 'floyd' as const,
    };
    const a = ditherFrame(photo, options);
    const b = ditherFrame(photo, options);
    expect(Array.from(a.indices)).toEqual(Array.from(b.indices));
    expect(Array.from(a.palette as Uint8Array)).toEqual(Array.from(b.palette as Uint8Array));

    for (const algorithm of ['floyd', 'bayer4', 'bayer8', 'bluenoise', 'threshold'] as const) {
      const frame = ditherFrame(photo, { ...options, algorithm });
      expect(frame.indices).toHaveLength(48 * 48);
      // A gradient plus two flat regions must reach more than one palette ink.
      expect(new Set(frame.indices).size).toBeGreaterThan(1);
      for (const index of frame.indices) expect(index).toBeLessThan(frame.levels);
    }
  });

  it('applies the edge pass in colour, darkening the result', () => {
    const stripe = rgbPixels(32, 32, (x) => (x < 16 ? [240, 240, 240] : [20, 20, 20]));
    const plain = ditherFrame(stripe, {
      width: 32,
      height: 32,
      levels: 16,
      colors: 16,
      algorithm: 'floyd',
    });
    const edges = ditherFrame(stripe, {
      width: 32,
      height: 32,
      levels: 16,
      colors: 16,
      algorithm: 'floyd',
      edge: 'sobel',
    });
    const plainMean = meanRgb(plain.indices, plain.palette as Uint8Array);
    const edgeMean = meanRgb(edges.indices, edges.palette as Uint8Array);
    const sum = (rgb: [number, number, number]): number => rgb[0] + rgb[1] + rgb[2];
    expect(sum(edgeMean)).toBeLessThan(sum(plainMean));
  });

  it('renders a flat tone as the right ink mix on a regular ordered screen', () => {
    // Black / mid-gray / white bands: the two-ink palette is black + white, so
    // the mid band must be reproduced by mixing them.
    const bands = rgbPixels(64, 48, (_x, y) => {
      if (y < 16) return [0, 0, 0];
      if (y < 32) return [128, 128, 128];
      return [255, 255, 255];
    });
    const frame = ditherFrame(bands, {
      width: 64,
      height: 48,
      levels: 2,
      colors: 2,
      algorithm: 'bayer8',
    });
    const palette = frame.palette as Uint8Array;
    expect(palette.length).toBe(6);
    // 128 sRGB is 0.2159 in linear light, so ~21.6% of the dots are paper.
    let paper = 0;
    const rowPaper: number[] = [];
    for (let y = 16; y < 32; y += 1) {
      let row = 0;
      for (let x = 0; x < 64; x += 1) {
        if ((frame.indices[y * 64 + x] as number) === 1) row += 1;
      }
      rowPaper.push(row);
      paper += row;
    }
    const fraction = paper / (16 * 64);
    expect(fraction).toBeGreaterThan(0.16);
    expect(fraction).toBeLessThan(0.28);
    // Bayer 8×8 tiles every 8 rows: the ink count repeats, which is what makes
    // the screen read as a regular pattern instead of noise.
    for (let i = 0; i < 8; i += 1) {
      expect(rowPaper[i]).toBe(rowPaper[i + 8] as number);
    }
  });

  it('reports the same two-pass progress total as the luminance path', () => {
    const totals = new Set<number>();
    ditherFrame(photo, {
      width: 16,
      height: 8,
      levels: 8,
      colors: 8,
      algorithm: 'floyd',
      onProgress: (info) => totals.add(info.total),
    });
    expect([...totals]).toEqual([16]);
  });
});
