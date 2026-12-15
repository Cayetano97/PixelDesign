// Dither palettes: the ink/paper identity of the artifact.
//
// Fixed palettes: colours are sRGB byte triplets ordered dark -> light, and the
// list length is the level count the quantiser targets (2 = true 1-bit, 3 =
// zine/newsprint, 4 = Game Boy camera). Entries are used byte-exactly by the
// preview and the indexed PNG export, so no palette colour is ever re-quantised
// downstream.
//
// `original` is the color identity: it has no fixed colours. Each conversion
// extracts an adaptive palette of `Settings.colors` entries from the image and
// dithers the raster in RGB against it, so the artifact keeps the source's own
// colours. Its `colors` list below only feeds the UI swatch.
//
// `mono` reuses the app's locked PNG background/ink pair (#0a0a0a / #f2f0eb)
// so existing visual contracts (TUI chrome, PNG bg) stay recognisable.

import type { PaletteId } from '../types';

export interface Palette {
  readonly id: PaletteId;
  /** Dark -> light. Length is the level count (fixed palettes only). */
  readonly colors: ReadonlyArray<readonly [number, number, number]>;
  /** True when the real entry count comes from the per-conversion palette. */
  readonly adaptive?: boolean;
}

export const PALETTES: Record<PaletteId, Palette> = {
  original: {
    id: 'original',
    adaptive: true,
    // Swatch only: a representative spread, not the conversion palette.
    colors: [
      [18, 18, 22],
      [86, 60, 54],
      [139, 86, 74],
      [176, 120, 96],
      [110, 150, 170],
      [216, 164, 132],
      [236, 202, 148],
      [236, 236, 232],
    ],
  },
  mono: {
    id: 'mono',
    colors: [
      [10, 10, 10],
      [242, 240, 235],
    ],
  },
  paper: {
    id: 'paper',
    colors: [
      [20, 18, 16],
      [247, 244, 236],
    ],
  },
  amber: {
    id: 'amber',
    colors: [
      [10, 10, 10],
      [255, 176, 0],
    ],
  },
  cyan: {
    id: 'cyan',
    colors: [
      [6, 16, 20],
      [127, 227, 224],
    ],
  },
  zine: {
    id: 'zine',
    colors: [
      [16, 16, 16],
      [143, 139, 131],
      [244, 240, 230],
    ],
  },
  gameboy: {
    id: 'gameboy',
    colors: [
      [15, 56, 15],
      [48, 98, 48],
      [139, 172, 15],
      [155, 188, 15],
    ],
  },
  // PICO-8's 16 colours, reordered dark -> light by Rec.709 luminance: the
  // fixed-palette path quantises by luminance index, so entry order IS the
  // tone ramp and the console's own index order would scramble it.
  pico8: {
    id: 'pico8',
    colors: [
      [0, 0, 0],
      [29, 43, 83],
      [126, 37, 83],
      [255, 0, 77],
      [95, 87, 79],
      [171, 82, 54],
      [0, 135, 81],
      [131, 118, 156],
      [41, 173, 255],
      [255, 119, 168],
      [0, 228, 54],
      [255, 163, 0],
      [194, 195, 199],
      [255, 204, 170],
      [255, 236, 39],
      [255, 241, 232],
    ],
  },
  // User-pasted inks. Adaptive flag: the real entries are Settings.customHex
  // parsed per conversion and carried back on the frame; the two colours
  // here only keep stale-frame fallbacks paintable (never black-on-black).
  custom: {
    id: 'custom',
    adaptive: true,
    colors: [
      [0, 0, 0],
      [255, 255, 255],
    ],
  },
};

// Palette order in the UI: the color default first, then the stylized sets.
export const PALETTE_IDS = Object.keys(PALETTES) as PaletteId[];

export const DEFAULT_PALETTE: PaletteId = 'original';

// Adaptive palette sizes. 256 is the indexed-PNG ceiling; 2 is the duotone
// screen, 8 the print default (visible screen that still keeps colour) and 32+
// the photographic palettes where the dither texture lives mostly in gradients.
export const COLOR_PRESETS: readonly number[] = [2, 4, 8, 16, 32, 64, 128, 256];
export const DEFAULT_COLORS = 8;
export const MIN_COLORS = 2;
export const MAX_COLORS = 256;

export function isPaletteId(raw: unknown): raw is PaletteId {
  return typeof raw === 'string' && Object.prototype.hasOwnProperty.call(PALETTES, raw);
}

export function paletteOf(id: PaletteId): Palette {
  return PALETTES[isPaletteId(id) ? id : DEFAULT_PALETTE];
}

// True for the adaptive color identity (RGB palette derived per conversion).
export function isColorPalette(id: PaletteId): boolean {
  return paletteOf(id).adaptive === true;
}

export function levelCountOf(id: PaletteId): number {
  return paletteOf(id).colors.length;
}

export interface ColorsClamp {
  value: number;
  clamped: boolean;
}

// Adaptive palette sizes are integers in [MIN_COLORS, MAX_COLORS]. Unknown
// input falls back to the documented default instead of a 1-color palette.
export function clampColors(raw: number): ColorsClamp {
  if (!Number.isFinite(raw)) return { value: DEFAULT_COLORS, clamped: true };
  const rounded = Math.round(raw);
  if (rounded < MIN_COLORS) return { value: MIN_COLORS, clamped: true };
  if (rounded > MAX_COLORS) return { value: MAX_COLORS, clamped: true };
  return { value: rounded, clamped: false };
}

// CSS color for a palette entry ('rgb(r, g, b)'), used by swatches.
export function paletteCss(color: readonly [number, number, number]): string {
  return `rgb(${color[0]}, ${color[1]}, ${color[2]})`;
}
