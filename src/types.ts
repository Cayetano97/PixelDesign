// Shared contracts between App, Worker, and conversion libs.
// One sampled raster, three artifacts (see lib/modes.ts): `dither` paints
// the palette indices as pixels, `pixel` quantises nearest-colour on a low
// grid, and `ascii` paints glyphs from the same indices.
import type { ImageEdits } from './lib/edits';

// Error-diffusion family: floyd (photo default), atkinson (classic Mac
// contrast), stucki / sierra / burkes / jjn (progressively wider kernels:
// smoother tone, less structured grain). Ordered family: bayer4/bayer8
// (visible screened pattern), bluenoise (natural, pattern-free). threshold is
// plain quantisation for hard-edged graphic work.
export type DitherAlgorithm =
  | 'floyd'
  | 'atkinson'
  | 'stucki'
  | 'sierra'
  | 'burkes'
  | 'jjn'
  | 'bayer4'
  | 'bayer8'
  | 'bluenoise'
  | 'halftone'
  | 'threshold';

// Edge pre-pass on the sampled luminance grid (darkens outlines).
export type EdgeKind = 'off' | 'sobel';

// Palette identity. `original` keeps the image's own colours through an
// adaptive palette derived per conversion (its entry count is `Settings.colors`);
// every other id is a fixed ink/paper set whose entry count is the output level
// count (2, 3, or 4).
export type PaletteId =
  'original' | 'mono' | 'paper' | 'amber' | 'cyan' | 'zine' | 'gameboy' | 'pico8' | 'custom';

export type Locale = 'en' | 'es';

// main -> worker (pixels.data.buffer transferred, zero-copy)
export interface ConvertRequest {
  id: number;
  pixels: ImageData;
  // Output raster size in pixels. The pixels buffer is sampled onto exactly
  // this grid (one sample per output pixel on the normal path).
  width: number;
  height: number;
  // Number of palette entries the grid is quantised to (fixed palettes), or the
  // requested adaptive palette size when `colors` is present.
  levels: number;
  algorithm: DitherAlgorithm;
  edge?: EdgeKind;
  // Adaptive color palette size. Present only for the `original` palette: the
  // worker derives the palette from the sampled raster and dithers in RGB.
  colors?: number;
  // Explicit RGB triplets for the `custom` palette (3 x levels bytes). When
  // present the worker quantises against exactly these inks instead of
  // extracting a palette from the image.
  paletteRgb?: Uint8Array;
}

// worker -> main (stale ids dropped by the client)
export interface ConvertResponse {
  id: number;
  width: number;
  height: number;
  levels: number;
  // One palette index per pixel, row-major, values in [0, levels).
  indices: Uint8Array;
  // Present only in the adaptive color path: RGB triplets for every index
  // (3 × levels bytes), used byte-exactly by the preview and the PNG export.
  palette?: Uint8Array;
}

// Conversion phases: sample = per-row luminance sweep, edge = sobel pass
// (only when enabled), quantize = dither/quantisation pass.
export type ConvertPhase = 'sample' | 'edge' | 'quantize';

// Row-boundary progress emitted by ditherFrame. `done` accumulates across
// enabled passes and `total` is their combined row count.
export interface ConvertProgress {
  phase: ConvertPhase;
  done: number;
  total: number;
}

// Additive worker -> main progress message. Progress is advisory only: the
// client must branch on `type === 'progress'` BEFORE the pending-id lookup, so
// it never resolves a request and never clears its timeout.
export interface ConvertProgressMessage extends ConvertProgress {
  type: 'progress';
  id: number;
}

export interface Settings {
  // Render mode: dither (default), pixel art, or ASCII glyphs.
  mode: 'dither' | 'pixel' | 'ascii';
  // Character-grid width for ASCII mode (40-320 cells).
  asciiCols: number;
  // Glyph ramp id for ASCII mode (see lib/modes.ts ASCII_RAMPS).
  asciiRamp: 'classic' | 'blocks' | 'dots' | 'binary';
  // Glyph colour: each cell's palette colour, or one mono ink.
  asciiColour: 'cell' | 'mono';
  // Mirror the glyph ramp (dark cells draw dense glyphs).
  asciiInvert: boolean;
  // Output raster width in pixels.
  cols: number;
  // Display scale: screen/export pixels per output pixel.
  cell: number;
  palette: PaletteId;
  // Adaptive color palette size (only meaningful for `palette: 'original'`).
  colors: number;
  // Raw hex list for `palette: 'custom'` (committed text only, never parsed
  // at rest; parsing lives in lib/customPalette.ts).
  customHex: string;
  algorithm: DitherAlgorithm;
  edge: EdgeKind;
  locale: Locale;
  // Crop/rotate/flip/tonal/background. Values only (never bytes); part of the
  // conversion key when non-default; reset restores DEFAULT_EDITS while
  // keeping the decoded bitmap (distinct from clear).
  edits: ImageEdits;
}
