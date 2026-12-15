import { describe, expect, it } from 'vitest';
import {
  COLOR_PRESETS,
  DEFAULT_COLORS,
  DEFAULT_PALETTE,
  MAX_COLORS,
  MIN_COLORS,
  PALETTES,
  PALETTE_IDS,
  clampColors,
  isColorPalette,
  isPaletteId,
  levelCountOf,
  paletteCss,
  paletteOf,
} from './palette';

describe('palettes', () => {
  it('exposes exactly the shipped palette identities, color first', () => {
    expect(PALETTE_IDS).toEqual([
      'original',
      'mono',
      'paper',
      'amber',
      'cyan',
      'zine',
      'gameboy',
      'pico8',
      'custom',
    ]);
  });

  it('defaults to the adaptive color identity', () => {
    expect(DEFAULT_PALETTE).toBe('original');
    expect(isColorPalette(DEFAULT_PALETTE)).toBe(true);
    expect(isColorPalette('mono')).toBe(false);
    expect(isColorPalette('gameboy')).toBe(false);
  });

  it('declares a level count that matches its colour list', () => {
    for (const id of PALETTE_IDS) {
      expect(PALETTES[id].colors.length).toBe(levelCountOf(id));
    }
    expect(levelCountOf('mono')).toBe(2);
    expect(levelCountOf('zine')).toBe(3);
    expect(levelCountOf('gameboy')).toBe(4);
  });

  it('barely anchors mono on the app background and ink pair', () => {
    // #0a0a0a / #f2f0eb: the locked PNG background and ink from the ASCII era,
    // kept so the TUI chrome and exports stay visually consistent.
    expect(paletteOf('mono').colors).toEqual([
      [10, 10, 10],
      [242, 240, 235],
    ]);
  });

  it('uses the real DMG Game Boy greens for the four-level palette', () => {
    expect(paletteOf('gameboy').colors).toEqual([
      [15, 56, 15],
      [48, 98, 48],
      [139, 172, 15],
      [155, 188, 15],
    ]);
  });

  it('orders every palette swatch dark to light', () => {
    const luma = ([r, g, b]: readonly [number, number, number]): number =>
      0.2126 * r + 0.7152 * g + 0.0722 * b;
    for (const id of PALETTE_IDS) {
      const colors = PALETTES[id].colors;
      for (let i = 1; i < colors.length; i += 1) {
        expect(luma(colors[i] as [number, number, number])).toBeGreaterThan(
          luma(colors[i - 1] as [number, number, number]),
        );
      }
    }
  });

  it('demotes unknown ids to the color default', () => {
    expect(isPaletteId('neon')).toBe(false);
    expect(paletteOf('neon' as never).id).toBe('original');
  });

  it('serialises swatch colours as CSS', () => {
    expect(paletteCss([1, 2, 3])).toBe('rgb(1, 2, 3)');
  });
});

describe('adaptive colour count', () => {
  it('offers the documented presets and defaults to 8', () => {
    expect(COLOR_PRESETS).toEqual([2, 4, 8, 16, 32, 64, 128, 256]);
    expect(DEFAULT_COLORS).toBe(8);
    expect(MIN_COLORS).toBe(2);
    expect(MAX_COLORS).toBe(256);
  });

  it('clamps to the PNG palette window and falls back on junk', () => {
    expect(clampColors(64)).toEqual({ value: 64, clamped: false });
    expect(clampColors(4.6)).toEqual({ value: 5, clamped: false });
    expect(clampColors(1)).toEqual({ value: MIN_COLORS, clamped: true });
    expect(clampColors(999)).toEqual({ value: MAX_COLORS, clamped: true });
    expect(clampColors(Number.NaN)).toEqual({ value: DEFAULT_COLORS, clamped: true });
  });
});
