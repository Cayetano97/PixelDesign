// Viewport-fit math: derive the output width (cols) from the stage width at
// the current pixel size so the preview fills the viewport from the moment an
// image loads. Output pixels are square, so one output pixel occupies exactly
// `cell` CSS pixels on both axes.
// Pure and input-guarded (jsdom reports clientWidth=0 → null → callers skip).

import { MAX_COLS, clampCell, clampCols } from './limits';

// Chrome outside the canvas: the stage shell is flush (no viewport padding, no
// panel border), so the only chrome is .preview-scroll's padding
// (2 × 0.75rem = 24px under the global border-box reset). clientWidth is
// measured on main.viewport, which has no padding or border of its own;
// .preview-panel adds none; the canvas `max-width: 100%` caps it to
// .preview-scroll's content box. Usable width = clientWidth − 24.
export const VIEWPORT_CHROME_PX = 24;

// Fits columns to a viewport content width at the given pixel size.
// Returns null for invalid inputs so callers can skip (jsdom clientWidth=0).
export function fitCols(viewportWidth: number, cellPx: number): number | null {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= VIEWPORT_CHROME_PX) return null;
  if (!Number.isFinite(cellPx) || cellPx <= 0) return null;
  const usable = viewportWidth - VIEWPORT_CHROME_PX;
  return clampCols(Math.round(usable / cellPx)).value;
}

// Width fit with a native floor and a second lever for wide stages: the raster
// never goes below `floorCols` (the edited source width - width is resolution,
// so the viewport must not shrink it), and once the column fit saturates at
// MAX_COLS, raising the pixel size (display zoom) is the only way to keep
// filling the width. Below the cap the column fit already fills the width
// within one pixel, so cell passes through untouched. The zoom floors so the
// intrinsic canvas never exceeds the stage width; contain-fit then scales both
// axes if the document height still overflows.
export function fitZoom(
  viewportWidth: number,
  cellPx: number,
  floorCols = 0,
): { cols: number; cell: number } | null {
  const cols = fitCols(viewportWidth, cellPx);
  if (cols === null) return null;
  const target = clampCols(Math.max(cols, floorCols)).value;
  if (target < MAX_COLS) return { cols: target, cell: cellPx };
  const zoom = Math.floor((viewportWidth - VIEWPORT_CHROME_PX) / MAX_COLS);
  return { cols: target, cell: clampCell(Math.max(cellPx, zoom)).value };
}

// Contain-fit scale for the rendered document: the canvas always FILLS the
// stage's limiting axis (both axes contained, no internal scrolling), up or
// down. Upscaling is display-only (CSS transform over an unchanged backing
// store, pixelated for rasters) - resolution stays an export/pattern
// property, never the framing. This is what keeps the on-screen size stable
// across modes whose internal grids differ wildly (128-dot pixel art vs
// 160-char ASCII vs native dither). Returns 1 for invalid or unmeasured
// stages (jsdom reports clientWidth/clientHeight = 0) so callers can skip.
export function fitScale(
  availableWidth: number,
  availableHeight: number,
  documentWidth: number,
  documentHeight: number,
): number {
  if (
    !Number.isFinite(availableWidth) ||
    !Number.isFinite(availableHeight) ||
    !Number.isFinite(documentWidth) ||
    !Number.isFinite(documentHeight) ||
    availableWidth <= 0 ||
    availableHeight <= 0 ||
    documentWidth <= 0 ||
    documentHeight <= 0
  ) {
    return 1;
  }
  return Math.min(availableWidth / documentWidth, availableHeight / documentHeight);
}
