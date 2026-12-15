// Render modes: one sampled raster, three artifacts.
//
// `dither` is the original path (algorithm + palette as chosen). `pixel`
// forces plain nearest-colour quantisation (`threshold`) onto a low grid:
// downscale + palette snap with no diffusion is exactly a pixel-art
// conversion, so it needs no second engine. `ascii` also quantises with
// `threshold`, but on a character grid (far fewer cells, rows halved for the
// ~1:2 glyph aspect) and the Preview/Export paint glyphs instead of pixels.
// All display-only ASCII choices (ramp, colour, invert) stay out of the
// conversion key: repainting glyphs from the same frame is ~free, while a
// reconversion is not.

import type { DitherAlgorithm, Settings } from '../types';

// Mode lives in types.ts via Settings; re-exported here so mode consumers
// import one module.
export type RenderMode = Settings['mode'];
export type AsciiRampId = Settings['asciiRamp'];
export type AsciiColourMode = Settings['asciiColour'];

export const RENDER_MODES: readonly RenderMode[] = ['dither', 'pixel', 'ascii'];

export function isRenderMode(raw: unknown): raw is RenderMode {
  return raw === 'dither' || raw === 'pixel' || raw === 'ascii';
}

// Runtime-tolerant accessors: settings fixtures/payloads predating a field
// read as the documented default instead of undefined.
export function modeOf(settings: Settings): RenderMode {
  return isRenderMode(settings.mode) ? settings.mode : 'dither';
}

// Character grids are tiny by design: beyond ~320 columns the glyphs stop
// reading as text and the TXT export stops being pastable.
export const MIN_ASCII_COLS = 40;
export const MAX_ASCII_COLS = 320;
export const DEFAULT_ASCII_COLS = 160;
export const ASCII_PRESETS: readonly number[] = [80, 120, 160, 240];
export const PIXEL_PRESETS: readonly number[] = [64, 128, 256, 512];

export interface AsciiClamp {
  value: number;
  clamped: boolean;
}

export function clampAsciiCols(raw: number): AsciiClamp {
  if (!Number.isFinite(raw)) return { value: DEFAULT_ASCII_COLS, clamped: true };
  const rounded = Math.round(raw);
  if (rounded < MIN_ASCII_COLS) return { value: MIN_ASCII_COLS, clamped: true };
  if (rounded > MAX_ASCII_COLS) return { value: MAX_ASCII_COLS, clamped: true };
  return { value: rounded, clamped: false };
}

// Glyph ramps, dark -> light (first glyph = darkest cell = empty ink).
// `blocks` uses Unicode block elements for a chunky terminal wall; `dots`
// is the halftone-adjacent small set; `binary` is the matrix read.
export const ASCII_RAMPS: Record<AsciiRampId, string> = {
  classic: ' .:-=+*#%@',
  blocks: ' ░▒▓█',
  dots: ' ·:∙●',
  binary: ' 01',
};

export const ASCII_RAMP_IDS = Object.keys(ASCII_RAMPS) as AsciiRampId[];

export function isAsciiRampId(raw: unknown): raw is AsciiRampId {
  return typeof raw === 'string' && Object.prototype.hasOwnProperty.call(ASCII_RAMPS, raw);
}

export function rampOf(settings: Settings): AsciiRampId {
  return isAsciiRampId(settings.asciiRamp) ? settings.asciiRamp : 'classic';
}

export function asciiColourOf(settings: Settings): AsciiColourMode {
  return settings.asciiColour === 'mono' ? 'mono' : 'cell';
}

// Effective quantisation per mode. Dither keeps the user's algorithm;
// pixel/ascii are nearest-colour by definition (any diffusion would put
// pattern where the artifact must be flat cells/glyphs).
export function effectiveAlgorithm(settings: Settings): DitherAlgorithm {
  return modeOf(settings) === 'dither' ? settings.algorithm : 'threshold';
}

// Sobel ink darkens outlines pre-quantisation; glyphs already encode edges
// through their ramp, so ASCII never pays for the edge pass.
export function effectiveEdge(settings: Settings): Settings['edge'] {
  return modeOf(settings) === 'ascii' ? 'off' : settings.edge;
}

// Output grid width per mode: ASCII has its own (small) column count so the
// dither width the user dialled in survives a round trip through ASCII.
export function effectiveCols(settings: Settings): number {
  return modeOf(settings) === 'ascii'
    ? clampAsciiCols(settings.asciiCols ?? DEFAULT_ASCII_COLS).value
    : settings.cols;
}

// Rows for a mode: characters are ~twice as tall as wide, so ASCII halves
// the row count or the picture stretches vertically 2:1.
export function effectiveRows(rows: number, settings: Settings): number {
  return modeOf(settings) === 'ascii' ? Math.max(1, Math.round(rows / 2)) : rows;
}

// Glyph for one palette index: index fraction across the level count maps
// onto the ramp; invert mirrors it (light-on-dark vs dark-on-light reads).
export function glyphFor(
  index: number,
  levels: number,
  rampId: AsciiRampId,
  invert: boolean,
): string {
  const ramp = ASCII_RAMPS[rampId];
  const max = Math.max(1, levels - 1);
  const clamped = Math.min(max, Math.max(0, Math.round(index)));
  const step = invert ? max - clamped : clamped;
  const at = Math.min(ramp.length - 1, Math.floor((step / max) * ramp.length));
  return ramp[at] ?? ' ';
}

export interface AsciiFrameLike {
  readonly width: number;
  readonly height: number;
  readonly levels: number;
  readonly indices: ArrayLike<number>;
}

// The TXT artifact: row-major glyphs, trailing spaces trimmed per row (the
// dark edge of a photo is usually empty ink and pasted text stays clean).
export function asciiText(frame: AsciiFrameLike, rampId: AsciiRampId, invert: boolean): string {
  const lines: string[] = [];
  for (let y = 0; y < frame.height; y += 1) {
    let line = '';
    const rowStart = y * frame.width;
    for (let x = 0; x < frame.width; x += 1) {
      line += glyphFor(frame.indices[rowStart + x] ?? 0, frame.levels, rampId, invert);
    }
    lines.push(line.replace(/ +$/, ''));
  }
  return lines.join('\n');
}
