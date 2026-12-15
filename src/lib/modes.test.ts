import { describe, expect, it } from 'vitest';
import {
  clampAsciiCols,
  effectiveAlgorithm,
  effectiveCols,
  effectiveEdge,
  effectiveRows,
  glyphFor,
  isRenderMode,
  modeOf,
  asciiText,
} from './modes';
import { DEFAULT_SETTINGS } from './persist';

describe('render modes', () => {
  it('defaults to dither', () => {
    expect(DEFAULT_SETTINGS.mode).toBe('dither');
    expect(modeOf(DEFAULT_SETTINGS)).toBe('dither');
  });

  it('recognises only the three modes', () => {
    expect(isRenderMode('pixel')).toBe(true);
    expect(isRenderMode('ascii')).toBe(true);
    expect(isRenderMode('hologram')).toBe(false);
    expect(modeOf({ ...DEFAULT_SETTINGS, mode: 'hologram' as never })).toBe('dither');
  });

  it('pixel and ascii force threshold, dither keeps the algorithm', () => {
    expect(effectiveAlgorithm({ ...DEFAULT_SETTINGS, algorithm: 'floyd' })).toBe('floyd');
    expect(effectiveAlgorithm({ ...DEFAULT_SETTINGS, mode: 'pixel', algorithm: 'floyd' })).toBe(
      'threshold',
    );
    expect(effectiveAlgorithm({ ...DEFAULT_SETTINGS, mode: 'ascii', algorithm: 'bayer8' })).toBe(
      'threshold',
    );
  });

  it('ascii drops the Sobel pass and halves rows for glyph aspect', () => {
    const ascii = { ...DEFAULT_SETTINGS, mode: 'ascii' as const, edge: 'sobel' as const };
    expect(effectiveEdge(ascii)).toBe('off');
    expect(effectiveEdge({ ...DEFAULT_SETTINGS, edge: 'sobel' })).toBe('sobel');
    expect(effectiveRows(100, ascii)).toBe(50);
    expect(effectiveRows(100, DEFAULT_SETTINGS)).toBe(100);
    expect(effectiveRows(1, ascii)).toBe(1);
  });

  it('ascii width comes from its own grid, clamped 40..320', () => {
    expect(effectiveCols({ ...DEFAULT_SETTINGS, mode: 'ascii', asciiCols: 120 })).toBe(120);
    expect(effectiveCols({ ...DEFAULT_SETTINGS, mode: 'ascii', asciiCols: 9999 })).toBe(320);
    expect(effectiveCols({ ...DEFAULT_SETTINGS, cols: 800 })).toBe(800);
    expect(clampAsciiCols(10)).toEqual({ value: 40, clamped: true });
    expect(clampAsciiCols(Number.NaN).value).toBe(160);
  });
});

describe('glyph mapping', () => {
  it('maps darkest index to the empty glyph and lightest to the densest', () => {
    expect(glyphFor(0, 10, 'classic', false)).toBe(' ');
    expect(glyphFor(9, 10, 'classic', false)).toBe('@');
    expect(glyphFor(0, 10, 'classic', true)).toBe('@');
    expect(glyphFor(99, 10, 'blocks', false)).toBe('█');
    expect(glyphFor(-3, 2, 'binary', false)).toBe(' ');
  });

  it('builds trimmed text rows', () => {
    const frame = {
      width: 4,
      height: 2,
      levels: 2,
      indices: new Uint8Array([0, 1, 1, 0, 1, 0, 0, 0]),
    };
    expect(asciiText(frame, 'binary', false)).toBe(' 11\n1');
  });
});
