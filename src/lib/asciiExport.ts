// Code-split ASCII PNG export (mirrors pngExport.ts): the glyph renderer
// stays out of the initial bundle until an ASCII export is clicked.
// The PNG is rendered at a fixed export cell (12x24 device px) so glyphs
// stay crisp at any preview zoom; the TXT export needs no chunk at all.

import type { PaletteId } from '../types';
import { paintAscii, type AsciiFrameLike } from './ascii';
import { downloadBlob } from './download';
import type { AsciiColourMode, AsciiRampId } from './modes';

export const ASCII_EXPORT_CELL_W = 12;
export const ASCII_EXPORT_CELL_H = 24;

export interface AsciiExportOptions {
  ramp: AsciiRampId;
  colour: AsciiColourMode;
  invert: boolean;
  isCurrent: () => boolean;
}

export async function downloadAsciiPng(
  filename: string,
  frame: AsciiFrameLike,
  palette: PaletteId,
  options: AsciiExportOptions,
): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = frame.width * ASCII_EXPORT_CELL_W;
  canvas.height = frame.height * ASCII_EXPORT_CELL_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d context unavailable');
  paintAscii(ctx, frame, palette, {
    ramp: options.ramp,
    colour: options.colour,
    invert: options.invert,
    cellW: ASCII_EXPORT_CELL_W,
    cellH: ASCII_EXPORT_CELL_H,
  });
  if (!options.isCurrent()) return;
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob || !options.isCurrent()) return;
  downloadBlob(blob, filename);
}
