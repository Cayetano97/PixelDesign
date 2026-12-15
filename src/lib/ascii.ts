// ASCII paint path: frame indices -> glyphs on a 2D context. Shared by the
// live Preview repaint and the code-split PNG export so both draw the exact
// same artifact. Runs are batched per row (consecutive cells sharing glyph
// AND colour become one fillText), so a 320x160 grid costs a few hundred
// text draws, not 51k.

import type { PaletteId } from '../types';
import { glyphFor, type AsciiColourMode, type AsciiRampId } from './modes';
import { frameColors, type Rgb } from './raster';

export interface AsciiFrameLike {
  readonly width: number;
  readonly height: number;
  readonly levels: number;
  readonly indices: ArrayLike<number>;
  readonly palette?: Uint8Array;
}

export interface AsciiPaintOptions {
  ramp: AsciiRampId;
  colour: AsciiColourMode;
  invert: boolean;
  // Device pixels per character cell.
  cellW: number;
  cellH: number;
}

function css(color: Rgb): string {
  return `rgb(${color[0]},${color[1]},${color[2]})`;
}

// Minimal structural ctx: real CanvasRenderingContext2D satisfies it, unit
// tests pass a recording stub. Only the members used here are required.
export interface AsciiContext {
  fillStyle: string | CanvasGradient | CanvasPattern;
  font: string;
  textAlign: string;
  textBaseline: string;
  fillRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
  measureText?(text: string): { width: number };
}

export function paintAscii(
  ctx: AsciiContext,
  frame: AsciiFrameLike,
  paletteId: PaletteId,
  options: AsciiPaintOptions,
): void {
  const colors = frameColors(frame, paletteId);
  const first = colors[0] ?? [0, 0, 0];
  const last = colors[colors.length - 1] ?? first;
  const { ramp, colour, invert, cellW, cellH } = options;
  // Background is the darkest ink; glyphs carry the cell colour (or the
  // lightest ink wholesale in mono mode).
  ctx.fillStyle = css(first);
  ctx.fillRect(0, 0, frame.width * cellW, frame.height * cellH);
  const fontFamily = "ui-monospace, 'SF Mono', Menlo, Consolas, monospace";
  let fontPx = cellH * 0.78;
  ctx.font = `${fontPx}px ${fontFamily}`;
  // Calibrate: run-batching centres each run, which is only exact when the
  // font's advance equals the cell width. One measurement per paint keeps
  // long runs from shrinking toward their centre (a circle would paint as
  // a tall ellipse otherwise).
  if (typeof ctx.measureText === 'function') {
    const advance = ctx.measureText('@@').width / 2;
    if (advance > 0) {
      fontPx *= cellW / advance;
      ctx.font = `${fontPx}px ${fontFamily}`;
    }
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const monoFill = css(last);
  for (let y = 0; y < frame.height; y += 1) {
    const rowStart = y * frame.width;
    let runText = '';
    let runFill = '';
    let runStart = 0;
    const flush = (end: number): void => {
      if (runText.trim() === '') return;
      ctx.fillStyle = runFill;
      // Centre the run: fillText with textAlign center anchors at run middle.
      ctx.fillText(runText, ((runStart + end) / 2) * cellW, (y + 0.5) * cellH);
    };
    for (let x = 0; x <= frame.width; x += 1) {
      const index = x < frame.width ? (frame.indices[rowStart + x] ?? 0) : -1;
      const glyph = index >= 0 ? glyphFor(index, frame.levels, ramp, invert) : '';
      const fill =
        colour === 'mono'
          ? monoFill
          : css(colors[Math.min(colors.length - 1, Math.max(0, index))] ?? first);
      if (x === 0) {
        runStart = 0;
        runText = glyph;
        runFill = fill;
      } else if (glyph === runText.slice(-1) && fill === runFill && glyph !== '') {
        runText += glyph;
      } else {
        flush(x);
        runStart = x;
        runText = glyph;
        runFill = fill;
      }
    }
  }
}
