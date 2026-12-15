// Index raster -> RGBA bytes. Shared by the Preview paint path and the PNG
// export's canvas fallback so both render byte-identical colours: the frame's
// own palette (adaptive colour) or the selected fixed palette is the only
// source of colour, and every pixel is opaque.
//
// `indicesToRgba` clamps an index outside the palette to the nearest end
// instead of reading out of bounds (a frame produced for a different level
// count can arrive while a palette change is in flight).

import type { PaletteId } from '../types';
import { paletteOf } from './palette';

export type Rgb = readonly [number, number, number];

export function indicesToRgba(
  indices: ArrayLike<number>,
  colors: readonly Rgb[],
  out: Uint8ClampedArray,
): void {
  const last = colors.length - 1;
  const first = colors[0] ?? [0, 0, 0];
  for (let i = 0; i < indices.length; i += 1) {
    const raw = indices[i] as number;
    const color = colors[raw > last ? last : raw] ?? first;
    const o = i * 4;
    out[o] = color[0];
    out[o + 1] = color[1];
    out[o + 2] = color[2];
    out[o + 3] = 255;
  }
}

// Palette a frame must be painted with: the adaptive bytes it carries when it
// came from the colour path, otherwise the selected fixed palette.
export function frameColors(frame: { palette?: Uint8Array }, paletteId: PaletteId): readonly Rgb[] {
  const bytes = frame.palette;
  if (bytes !== undefined && bytes.length >= 6 && bytes.length % 3 === 0) {
    const colors: Rgb[] = [];
    for (let i = 0; i < bytes.length; i += 3) {
      colors.push([bytes[i] as number, bytes[i + 1] as number, bytes[i + 2] as number]);
    }
    return colors;
  }
  return paletteOf(paletteId).colors;
}
