// Ingest limits and control clamps (pure math, unit-tested).
// Design contract: downscale when max edge > 4096px OR file > 15MB,
// preserving aspect ratio; cols 40-200; cell 4-16px.
// File-size downscale is truthful: when the edge fits but bytes exceed the
// limit, scale by sqrt(MAX_FILE/bytes) so the notice always matches smaller
// WxH (no flag-only claim). Orientation follows the browser's default
// createImageBitmap behavior (no EXIF parsing); animated inputs collapse to
// the first decoded frame browser-dependently (see images.ts).

export const MAX_EDGE_PX = 4096;
export const MAX_FILE_BYTES = 15 * 1024 * 1024;

export const MIN_COLS = 40;
// The output width is the artifact's resolution: one dot per output pixel. The
// ceiling matches the ingest edge limit (MAX_EDGE_PX), so a source that loaded
// without downscaling can always be dithered at its own pixel dimensions.
export const MAX_COLS = 4096;

// Width presets cover the useful range: screen-size dithering up to print.
export const COLS_PRESETS: readonly number[] = [800, 1600, 2400, 4096];

// CSS pixels per output dot at 1:1. 1 shows the dither exactly as exported;
// larger values zoom in for inspection on screen only.
export const MIN_CELL = 1;
export const MAX_CELL = 8;

// Budget for the output raster. One palette index per output pixel and a
// proxy at most that size, so 16,777,216 pixels covers a 4096 × 4096 raster -
// the largest source the intake accepts - with the index buffer at 16 MB. The
// worker's transient grids are the real ceiling (the color path keeps a 3-row
// error ring, never full-image error planes).
export const MAX_OUTPUT_PIXELS = 16_777_216;

export function isWithinOutputPixelBudget(cols: number, rows: number): boolean {
  return (
    Number.isSafeInteger(cols) &&
    Number.isSafeInteger(rows) &&
    cols > 0 &&
    rows > 0 &&
    cols <= Math.floor(MAX_OUTPUT_PIXELS / rows)
  );
}

export function assertOutputPixelBudget(cols: number, rows: number): void {
  if (!isWithinOutputPixelBudget(cols, rows)) {
    throw new RangeError(`dithered output exceeds the ${MAX_OUTPUT_PIXELS}-pixel limit`);
  }
}

export function needsDownscale(fileBytes: number, width: number, height: number): boolean {
  return width > MAX_EDGE_PX || height > MAX_EDGE_PX || fileBytes > MAX_FILE_BYTES;
}

export interface DownscaleResult {
  width: number;
  height: number;
  scale: number;
  downscaled: boolean;
}

// Scale to fit MAX_EDGE_PX preserving aspect ratio; within-limit passes through.
// When the edge fits but fileBytes exceeds MAX_FILE_BYTES, scale by
// sqrt(MAX_FILE_BYTES / fileBytes) so pixel area shrinks proportionally to the
// byte overage (aspect preserved, dims always shrink for realistic inputs).
// Edge overflow takes precedence; fileBytes <= 0 means unknown (edge only).
export function computeDownscale(width: number, height: number, fileBytes = 0): DownscaleResult {
  const edge = Math.max(width, height);
  if (edge <= 0 || !Number.isFinite(edge)) return { width, height, scale: 1, downscaled: false };
  if (edge > MAX_EDGE_PX) {
    const scale = MAX_EDGE_PX / edge;
    return {
      width: Math.max(1, Math.floor(width * scale)),
      height: Math.max(1, Math.floor(height * scale)),
      scale,
      downscaled: true,
    };
  }
  if (Number.isFinite(fileBytes) && fileBytes > MAX_FILE_BYTES) {
    const scale = Math.sqrt(MAX_FILE_BYTES / fileBytes);
    return {
      width: Math.max(1, Math.floor(width * scale)),
      height: Math.max(1, Math.floor(height * scale)),
      scale,
      downscaled: true,
    };
  }
  return { width, height, scale: 1, downscaled: false };
}

export interface ClampResult {
  value: number;
  clamped: boolean;
}

export function clampCols(raw: number): ClampResult {
  if (!Number.isFinite(raw)) return { value: MIN_COLS, clamped: true };
  const rounded = Math.round(raw);
  if (rounded < MIN_COLS) return { value: MIN_COLS, clamped: true };
  if (rounded > MAX_COLS) return { value: MAX_COLS, clamped: true };
  return { value: rounded, clamped: false };
}

export function clampCell(raw: number): ClampResult {
  if (!Number.isFinite(raw)) return { value: MIN_CELL, clamped: true };
  const rounded = Math.round(raw);
  if (rounded < MIN_CELL) return { value: MIN_CELL, clamped: true };
  if (rounded > MAX_CELL) return { value: MAX_CELL, clamped: true };
  return { value: rounded, clamped: false };
}
