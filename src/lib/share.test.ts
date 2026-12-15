import { describe, expect, it } from 'vitest';
import { mergeShareParams, serializeShareParams, shareParamsToPatch } from './share';
import { DEFAULT_SETTINGS } from './persist';

describe('shareable URL state', () => {
  it('serializes only non-default values', () => {
    expect(serializeShareParams(DEFAULT_SETTINGS)).toBe('');
    const qs = serializeShareParams({ ...DEFAULT_SETTINGS, mode: 'ascii', asciiCols: 120 });
    expect(qs).toContain('mode=ascii');
    expect(qs).toContain('asciiCols=120');
    expect(qs).not.toContain('cols=');
  });

  it('round-trips a full dither configuration', () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      palette: 'gameboy' as const,
      algorithm: 'atkinson' as const,
      cols: 640,
      edge: 'sobel' as const,
    };
    const patch = shareParamsToPatch(serializeShareParams(settings));
    expect(patch).toEqual({ palette: 'gameboy', cols: 640, algorithm: 'atkinson', edge: 'sobel' });
  });

  it('round-trips custom hex through URL encoding', () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      palette: 'custom' as const,
      customHex: '#000000 #ff004d',
    };
    const patch = shareParamsToPatch(serializeShareParams(settings));
    expect(patch.palette).toBe('custom');
    expect(patch.customHex).toBe('#000000 #ff004d');
  });

  it('drops junk values and clamps numeric ones', () => {
    const patch = shareParamsToPatch(
      '?mode=hologram&palette=nope&algorithm=bayer&cols=99999&asciiCols=2&ramp=warp&invert=yes',
    );
    expect(patch.mode).toBeUndefined();
    expect(patch.palette).toBeUndefined();
    expect(patch.algorithm).toBeUndefined();
    expect(patch.cols).toBe(4096);
    expect(patch.asciiCols).toBe(40);
    expect(patch.asciiRamp).toBeUndefined();
    expect(patch.asciiInvert).toBe(false);
  });

  it('merge leaves settings untouched without a query', () => {
    expect(mergeShareParams(DEFAULT_SETTINGS, '')).toBe(DEFAULT_SETTINGS);
    expect(mergeShareParams(DEFAULT_SETTINGS, '?mode=pixel').mode).toBe('pixel');
  });
});
