import { describe, expect, it } from 'vitest';
import { VIEWPORT_CHROME_PX, fitCols, fitScale, fitZoom } from './fit';
import { MAX_COLS, MAX_CELL, MIN_COLS } from './limits';

describe('fitCols', () => {
  it('clamps a very wide stage to the 4096-dot ceiling', () => {
    // (40000 − 24) / 8 = 4997 → clamped to 4096.
    expect(fitCols(40000, 8)).toBe(MAX_COLS);
    // (2000 − 24) / 8 = 247: in range, no clamp.
    expect(fitCols(2000, 8)).toBe(247);
  });

  it('fits one dot per CSS pixel at the default pixel size', () => {
    // (700 − 24) / 1 = 676 dots at 1:1.
    expect(fitCols(700, 1)).toBe(676);
  });

  it('returns the in-range fit for a mid-size stage', () => {
    // (700 − 24) / 8 = 84.5 → 85 (output pixels are square, so one pixel
    // occupies exactly `cell` CSS pixels on both axes).
    expect(fitCols(700, 8)).toBe(85);
  });

  it('fits a narrow stage at the largest cell size to the minimum', () => {
    // (400 − 24) / 16 = 23.5 → 24 → clamped up to 40.
    expect(fitCols(400, 16)).toBe(MIN_COLS);
  });

  it('returns null for too-narrow, zero, or negative widths', () => {
    expect(fitCols(10, 8)).toBeNull();
    expect(fitCols(VIEWPORT_CHROME_PX, 8)).toBeNull();
    expect(fitCols(0, 8)).toBeNull();
    expect(fitCols(-5, 8)).toBeNull();
  });

  it('returns null for invalid cell sizes', () => {
    expect(fitCols(800, 0)).toBeNull();
    expect(fitCols(800, NaN)).toBeNull();
    expect(fitCols(800, -4)).toBeNull();
  });

  it('never leaves the 40-4096 band for valid inputs', () => {
    expect(fitCols(150, 16)).toBe(MIN_COLS);
    expect(fitCols(160_000, 1)).toBe(MAX_COLS);
    expect(fitCols(700, 8)).toBeGreaterThanOrEqual(MIN_COLS);
    expect(fitCols(700, 8)).toBeLessThanOrEqual(MAX_COLS);
  });

  it('keeps the shared stage chrome allowance', () => {
    expect(VIEWPORT_CHROME_PX).toBe(24);
  });
});

describe('fitZoom', () => {
  it('returns the plain column fit with the cell untouched below the ceiling', () => {
    // (700 − 24) / 8 = 84.5 → 85 dots; no zoom lever needed.
    expect(fitZoom(700, 8)).toEqual({ cols: 85, cell: 8 });
  });

  it('keeps the user cell when the raw fit is in range', () => {
    // (1600 − 24) / 8 = 197 → in range, cell untouched.
    expect(fitZoom(1600, 8)).toEqual({ cols: 197, cell: 8 });
  });

  it('raises the cell to fill the stage once cols hit the dot ceiling', () => {
    // (90000 − 24) / 2 = 44988 → 4096 dots; zoom floor(89976 / 4096) = 21,
    // clamped to MAX_CELL (8), so the explicit 2 is raised for the stage.
    expect(fitZoom(90000, 2)).toEqual({ cols: MAX_COLS, cell: MAX_CELL });
  });

  it('caps the raised cell at MAX_CELL when the stage outgrows the dot cap', () => {
    // (40000 − 24) / 8 = 4997 → 4096 dots; zoom floor(39976 / 4096) = 9 → 8.
    expect(fitZoom(40000, 8)).toEqual({ cols: MAX_COLS, cell: MAX_CELL });
    // At the ceiling with the largest cell the zoom equals the caller value.
    expect(fitZoom(33000, MAX_CELL)).toEqual({ cols: MAX_COLS, cell: MAX_CELL });
  });

  it('never lowers the cell below the caller value', () => {
    // Usable 1916 at cell 16 → 120 dots (in range), the explicit 16 stays.
    expect(fitZoom(1940, 16)).toEqual({ cols: 120, cell: 16 });
    // At the ceiling the zoom (floor(33000 / 4096) = 8) equals the caller cell.
    expect(fitZoom(33000, MAX_CELL)).toEqual({ cols: MAX_COLS, cell: MAX_CELL });
  });

  it('never drops the raster below the native floor', () => {
    // A 1200-dot source on an 840-px stage keeps 1200 dots (width is
    // resolution); the preview contain-fits instead of shrinking the raster.
    expect(fitZoom(840, 1, 1200)).toEqual({ cols: 1200, cell: 1 });
    // A wider stage raises the fit above the native width as before.
    expect(fitZoom(1600, 1, 1200)).toEqual({ cols: 1576, cell: 1 });
    // The floor is clamped into the control window, like any other width.
    expect(fitZoom(840, 1, 100000)).toEqual({ cols: MAX_COLS, cell: 1 });
    // No floor keeps the legacy behavior byte-identical.
    expect(fitZoom(840, 1, 0)).toEqual({ cols: 816, cell: 1 });
  });

  it('returns null for the same invalid inputs as fitCols', () => {
    expect(fitZoom(10, 8)).toBeNull();
    expect(fitZoom(VIEWPORT_CHROME_PX, 8)).toBeNull();
    expect(fitZoom(0, 8)).toBeNull();
    expect(fitZoom(-5, 8)).toBeNull();
    expect(fitZoom(800, 0)).toBeNull();
    expect(fitZoom(800, NaN)).toBeNull();
    expect(fitZoom(800, -4)).toBeNull();
  });
});

describe('fitScale', () => {
  it('upscales a smaller document to fill the limiting axis', () => {
    // Height limits: 700/600 < 1200/900, so the doc fills the stage height.
    expect(fitScale(1200, 700, 900, 600)).toBeCloseTo(700 / 600, 10);
    expect(fitScale(600, 400, 600, 400)).toBe(1);
    // The mode-switch case: a 128-dot pixel raster in a wide stage fills it.
    const s = fitScale(1100, 800, 512, 512);
    expect(512 * s).toBeCloseTo(800, 10);
  });

  it('scales down by the limiting width', () => {
    // 1000 -> 500 is 0.5; height would allow 0.75, width wins.
    expect(fitScale(500, 600, 1000, 800)).toBeCloseTo(0.5, 10);
  });

  it('scales down by the limiting height (tall portrait frames)', () => {
    // 1000 -> 500 is 0.5; width would allow 0.8, height wins.
    expect(fitScale(800, 500, 1000, 1000)).toBeCloseTo(0.5, 10);
  });

  it('fits a portrait document inside a wide stage without overflow', () => {
    const scale = fitScale(1256, 626, 960, 1000);
    expect(scale).toBeCloseTo(0.626, 10);
    expect(960 * scale).toBeLessThanOrEqual(1256);
    expect(1000 * scale).toBeLessThanOrEqual(626);
  });

  it('returns 1 for unmeasured or invalid stages so callers can skip', () => {
    expect(fitScale(0, 600, 1000, 800)).toBe(1);
    expect(fitScale(900, 0, 1000, 800)).toBe(1);
    expect(fitScale(NaN, 600, 1000, 800)).toBe(1);
    expect(fitScale(900, 600, 0, 800)).toBe(1);
    expect(fitScale(900, 600, 1000, 0)).toBe(1);
    expect(fitScale(900, 600, Infinity, 800)).toBe(1);
  });
});
