// Unit coverage: defaults/sanitize, pipeline order lock, tonal spot values,
// transparent-over-background divergence, square-pixel geometry, budget
// validation before allocation, and source-bitmap immutability.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_EDITS,
  applyTonalAndComposite,
  computeEditedRows,
  computeEditedSize,
  editedBitmapToImageData,
  editsKey,
  isDefaultEdits,
  planEdits,
  resolveCropPixels,
  sanitizeCrop,
  sanitizeEdits,
} from './edits';
import { computeRows } from './dither';

function pixel(
  r: number,
  g: number,
  b: number,
  a = 255,
  edits = DEFAULT_EDITS,
): [number, number, number, number] {
  const data = new Uint8ClampedArray([r, g, b, a]);
  applyTonalAndComposite(data, edits);
  return [data[0] as number, data[1] as number, data[2] as number, data[3] as number];
}

describe('edit defaults and sanitize', () => {
  it('ships neutral defaults that take the legacy fast path', () => {
    expect(DEFAULT_EDITS).toEqual({
      crop: null,
      rotate: 0,
      flipH: false,
      flipV: false,
      brightness: 0,
      contrast: 0,
      saturation: 100,
      gamma: 1,
      invert: false,
      background: 'black',
    });
    expect(isDefaultEdits(DEFAULT_EDITS)).toBe(true);
    expect(editsKey(DEFAULT_EDITS)).toBe('');
  });

  it('clamps every field into its window on sanitize', () => {
    const clean = sanitizeEdits({
      rotate: 45 as never,
      brightness: 500,
      contrast: -500,
      saturation: -20,
      gamma: 99,
      background: 'neon' as never,
    });
    expect(clean.rotate).toBe(0);
    expect(clean.brightness).toBe(100);
    expect(clean.contrast).toBe(-100);
    expect(clean.saturation).toBe(0);
    expect(clean.gamma).toBe(3);
    expect(clean.background).toBe('black');
  });

  it('collapses full-frame and invalid crops to null (stable key)', () => {
    expect(sanitizeCrop(null)).toBeNull();
    expect(sanitizeCrop({ x: 0, y: 0, w: 1, h: 1 })).toBeNull();
    expect(sanitizeCrop({ x: NaN, y: 0, w: 1, h: 1 })).toBeNull();
    expect(sanitizeCrop({ x: -5, y: -5, w: 50, h: 50 })).toBeNull();
    const narrowed = sanitizeCrop({ x: 0.25, y: 0.25, w: 0.5, h: 0.5 });
    expect(narrowed).toEqual({ x: 0.25, y: 0.25, w: 0.5, h: 0.5 });
    expect(editsKey(sanitizeEdits({ crop: narrowed }))).not.toBe('');
    expect(editsKey(sanitizeEdits({}))).toBe('');
  });

  it('keys every non-default edit so the pixel cache invalidates', () => {
    const keys = new Set([
      editsKey(sanitizeEdits({ rotate: 90 })),
      editsKey(sanitizeEdits({ flipH: true })),
      editsKey(sanitizeEdits({ flipV: true })),
      editsKey(sanitizeEdits({ brightness: 10 })),
      editsKey(sanitizeEdits({ invert: true })),
      editsKey(sanitizeEdits({ background: 'white' })),
      editsKey(sanitizeEdits({ crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } })),
    ]);
    expect(keys.size).toBe(7);
    for (const key of keys) expect(key).not.toBe('');
  });
});

describe('pipeline order lock', () => {
  it('applies CROP -> ROTATE/FLIP dims -> square-pixel rows in that order', () => {
    // 800x400 source, center-half crop -> 400x200; rotate 90 swaps to
    // 200x400; rows then derive from the rotated size with square pixels.
    const edits = sanitizeEdits({ crop: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }, rotate: 90 });
    const rect = resolveCropPixels(800, 400, edits.crop);
    expect(rect).toEqual({ sx: 200, sy: 100, sw: 400, sh: 200 });
    const size = computeEditedSize(800, 400, edits);
    expect(size).toEqual({ width: 200, height: 400 });
    const plan = planEdits(800, 400, 100, edits);
    expect(plan.editedW).toBe(200);
    expect(plan.editedH).toBe(400);
    expect(plan.rows).toBe(computeRows(200, 400, 100));
    expect(plan.rows).toBe(200);
  });

  it('keeps dims for 0/180/flips and swaps only for 90/270', () => {
    const crop = { x: 0, y: 0, w: 0.5, h: 1 };
    expect(computeEditedSize(800, 400, { crop, rotate: 0 })).toEqual({ width: 400, height: 400 });
    expect(computeEditedSize(800, 400, { crop, rotate: 180 })).toEqual({ width: 400, height: 400 });
    expect(computeEditedSize(800, 400, { crop, rotate: 90 })).toEqual({ width: 400, height: 400 });
    // Non-square crop shows the swap: 400x200 -> 200x400.
    const half = { x: 0, y: 0, w: 0.5, h: 0.5 };
    expect(computeEditedSize(800, 400, { crop: half, rotate: 0 })).toEqual({
      width: 400,
      height: 200,
    });
    expect(computeEditedSize(800, 400, { crop: half, rotate: 270 })).toEqual({
      width: 200,
      height: 400,
    });
  });

  it('derives rows for square pixels (2:1 source -> half the rows)', () => {
    expect(computeEditedRows(800, 400, 100)).toBe(50);
    expect(computeEditedRows(400, 800, 100)).toBe(200);
    expect(computeEditedRows(400, 400, 100)).toBe(100);
    expect(planEdits(800, 400, 100, DEFAULT_EDITS).rows).toBe(50);
  });
});

describe('tonal spot values (order: composite, brightness, contrast, saturation, gamma, invert)', () => {
  it('leaves identity edits byte-identical', () => {
    expect(pixel(10, 128, 250)).toEqual([10, 128, 250, 255]);
  });

  it('pushes brightness to the rails', () => {
    expect(pixel(100, 100, 100, 255, sanitizeEdits({ brightness: 100 }))[0]).toBe(255);
    expect(pixel(100, 100, 100, 255, sanitizeEdits({ brightness: -100 }))[0]).toBe(0);
  });

  it('pivots contrast around 128 (spot: 100 at +100 -> 72)', () => {
    expect(pixel(100, 100, 100, 255, sanitizeEdits({ contrast: 100 }))[0]).toBe(72);
    expect(pixel(100, 100, 100, 255, sanitizeEdits({ contrast: -100 }))).toEqual([
      128, 128, 128, 255,
    ]);
  });

  it('desaturates pure red to Rec.709 gray (spot: ~54)', () => {
    const [r, g, b] = pixel(255, 0, 0, 255, sanitizeEdits({ saturation: 0 }));
    expect(r).toBe(g);
    expect(g).toBe(b);
    expect(r).toBeGreaterThanOrEqual(53);
    expect(r).toBeLessThanOrEqual(55);
  });

  it('treats gamma 1 as identity and gamma 2 as a darkening curve', () => {
    expect(pixel(128, 128, 128, 255, sanitizeEdits({ gamma: 1 }))[0]).toBe(128);
    const dark = pixel(128, 128, 128, 255, sanitizeEdits({ gamma: 2 }))[0] as number;
    expect(dark).toBeLessThan(128);
    expect(dark).toBeGreaterThan(50);
    expect(pixel(255, 255, 255, 255, sanitizeEdits({ gamma: 2 }))[0]).toBe(255);
  });

  it('inverts last (spot: 0 -> 255)', () => {
    expect(pixel(0, 0, 0, 255, sanitizeEdits({ invert: true }))).toEqual([255, 255, 255, 255]);
  });
});

describe('transparent compositing background', () => {
  it('diverges black vs white for a fully transparent pixel', () => {
    const black = pixel(10, 20, 30, 0, sanitizeEdits({ background: 'black' }));
    const white = pixel(10, 20, 30, 0, sanitizeEdits({ background: 'white' }));
    expect(black).toEqual([0, 0, 0, 255]);
    expect(white).toEqual([255, 255, 255, 255]);
  });

  it('blends semi-transparent samples toward the selected background', () => {
    const overBlack = pixel(255, 255, 255, 128, sanitizeEdits({ background: 'black' }))[0];
    const overWhite = pixel(255, 255, 255, 128, sanitizeEdits({ background: 'white' }))[0];
    expect(overBlack as number).toBeLessThan(overWhite as number);
  });

  it('keeps opaque pixels background-independent', () => {
    expect(pixel(90, 100, 110, 255, sanitizeEdits({ background: 'black' }))).toEqual(
      pixel(90, 100, 110, 255, sanitizeEdits({ background: 'white' })),
    );
  });
});

describe('budget and source safety', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects over-budget edited geometry before creating a canvas', () => {
    const createElement = vi.spyOn(document, 'createElement');
    expect(() => planEdits(1, 5000, 4096, DEFAULT_EDITS)).toThrow(/16777216-pixel limit/);
    expect(() =>
      editedBitmapToImageData({ width: 1, height: 5000 } as ImageBitmap, 4096, DEFAULT_EDITS),
    ).toThrow(/16777216-pixel limit/);
    expect(createElement).not.toHaveBeenCalled();
  });

  it('reads the source bitmap without mutating, closing, or persisting it', () => {
    const draws: unknown[][] = [];
    const fakeCtx = {
      imageSmoothingEnabled: false,
      imageSmoothingQuality: '',
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      scale: vi.fn(),
      drawImage: vi.fn((...args: unknown[]) => draws.push(args)),
      getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4).fill(128),
      })),
    };
    const fakeCanvas = { width: 0, height: 0, getContext: vi.fn(() => fakeCtx) };
    vi.spyOn(document, 'createElement').mockReturnValue(fakeCanvas as unknown as HTMLElement);
    const bitmap = { width: 8, height: 4, close: vi.fn() } as unknown as ImageBitmap;

    const out = editedBitmapToImageData(bitmap, 40, sanitizeEdits({ brightness: 100 }));

    expect(bitmap.close).not.toHaveBeenCalled();
    expect(Object.keys(bitmap).sort()).toEqual(['close', 'height', 'width']);
    expect(fakeCtx.drawImage).toHaveBeenCalledTimes(1);
    // Proxy readback (40 cols x rows @ SS=2) ran the tonal stage: 128 + full
    // brightness clamps to white, alpha forced opaque.
    expect(out.data[0]).toBe(255);
    expect(out.data[3]).toBe(255);
  });
});
