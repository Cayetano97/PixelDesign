import { describe, expect, it } from 'vitest';
import {
  MAX_CELL,
  MAX_COLS,
  MAX_EDGE_PX,
  MAX_FILE_BYTES,
  MAX_OUTPUT_PIXELS,
  MIN_CELL,
  MIN_COLS,
  clampCell,
  clampCols,
  computeDownscale,
  isWithinOutputPixelBudget,
  assertOutputPixelBudget,
  needsDownscale,
} from './limits';

describe('needsDownscale', () => {
  it('triggers past 4096px on any edge', () => {
    expect(needsDownscale(1024, 8000, 100)).toBe(true);
    expect(needsDownscale(1024, 100, 4097)).toBe(true);
  });

  it('triggers past 15MB even within pixel limits', () => {
    expect(needsDownscale(MAX_FILE_BYTES + 1, 1024, 768)).toBe(true);
  });

  it('passes within-limit images silently', () => {
    expect(needsDownscale(1024 * 1024, 1024, 768)).toBe(false);
    expect(needsDownscale(MAX_FILE_BYTES, MAX_EDGE_PX, MAX_EDGE_PX)).toBe(false);
  });
});

describe('computeDownscale', () => {
  it('scales an 8000px edge to fit 4096px preserving aspect', () => {
    const res = computeDownscale(8000, 4000);
    expect(res.downscaled).toBe(true);
    expect(res.width).toBe(4096);
    expect(res.height).toBe(2048);
    expect(res.scale).toBeCloseTo(0.512, 3);
  });

  it('passes through within-limit dimensions', () => {
    expect(computeDownscale(1024, 768)).toEqual({
      width: 1024,
      height: 768,
      scale: 1,
      downscaled: false,
    });
  });

  it('truthfully downscales a >15MB within-edge file to smaller dims', () => {
    // 1024x768 within 4096 edge but 20MB over the 15MB limit: must shrink,
    // never flag-only with unchanged WxH.
    const over = MAX_FILE_BYTES + 5 * 1024 * 1024;
    const res = computeDownscale(1024, 768, over);
    expect(res.downscaled).toBe(true);
    expect(res.width).toBeLessThan(1024);
    expect(res.height).toBeLessThan(768);
    // Aspect preserved: 1024/768 == 4/3 within rounding.
    expect(res.width / res.height).toBeCloseTo(1024 / 768, 2);
    expect(res.scale).toBeCloseTo(Math.sqrt(MAX_FILE_BYTES / over), 5);
  });

  it('prefers the edge bound when both edge and bytes exceed limits', () => {
    const res = computeDownscale(8000, 4000, MAX_FILE_BYTES + 1);
    expect(res.downscaled).toBe(true);
    expect(res.width).toBe(4096);
    expect(res.height).toBe(2048);
  });
});

describe('clamps', () => {
  it('clamps 5000 columns to the 4096 ceiling with a flag', () => {
    expect(clampCols(5000)).toEqual({ value: MAX_COLS, clamped: true });
    expect(clampCols(2500)).toEqual({ value: 2500, clamped: false });
    expect(clampCols(300)).toEqual({ value: 300, clamped: false });
  });

  it('keeps in-range columns untouched', () => {
    expect(clampCols(100)).toEqual({ value: 100, clamped: false });
    expect(clampCols(MIN_COLS)).toEqual({ value: MIN_COLS, clamped: false });
    expect(clampCols(MAX_COLS)).toEqual({ value: MAX_COLS, clamped: false });
  });

  it('bounds cell size to 1-8px', () => {
    expect(clampCell(0)).toEqual({ value: MIN_CELL, clamped: true });
    expect(clampCell(20)).toEqual({ value: MAX_CELL, clamped: true });
    expect(clampCell(8)).toEqual({ value: 8, clamped: false });
  });
});

describe('output pixel budget', () => {
  it('covers a full 4096 × 4096 raster and rejects output beyond it', () => {
    expect(MAX_OUTPUT_PIXELS).toBe(16_777_216);
    expect(isWithinOutputPixelBudget(4096, 4096)).toBe(true);
    expect(isWithinOutputPixelBudget(4096, 4097)).toBe(false);
    expect(() => assertOutputPixelBudget(4096, 4096)).not.toThrow();
    expect(() => assertOutputPixelBudget(4096, 4097)).toThrow(/16777216-pixel limit/);
  });

  it('rejects invalid dimensions without overflowing the cell-count calculation', () => {
    expect(isWithinOutputPixelBudget(0, 1)).toBe(false);
    expect(isWithinOutputPixelBudget(40, Number.MAX_SAFE_INTEGER + 1)).toBe(false);
    expect(() => assertOutputPixelBudget(40, Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
  });
});
