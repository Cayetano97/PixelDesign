// Shareable URL state: pixel-affecting settings ride in the query string
// (validated with the same guards as persisted settings), synced back via
// replaceState debounced with the settings save. Only non-default values
// are written, so the bare URL stays clean and old links keep working.

import type { Settings } from '../types';
import { isDitherAlgorithm, isEdgeKind } from './dither';
import { clampAsciiCols, isAsciiRampId, isRenderMode, modeOf } from './modes';
import { clampCols } from './limits';
import { DEFAULT_COLORS, clampColors, isPaletteId } from './palette';

// Defaults the serializer omits (mirrors the documented defaults).
const DEFAULT_MODE = 'dither';
const DEFAULT_ALGORITHM = 'bayer8';
const DEFAULT_COLS = 800;
const DEFAULT_ASCII_COLS = 160;

export function serializeShareParams(settings: Settings): string {
  const params = new URLSearchParams();
  const mode = modeOf(settings);
  if (mode !== DEFAULT_MODE) params.set('mode', mode);
  if (settings.palette !== 'original') params.set('palette', settings.palette);
  if (settings.palette === 'custom' && settings.customHex.trim() !== '') {
    params.set('custom', settings.customHex.slice(0, 8192));
  }
  if (settings.palette === 'original' && settings.colors !== DEFAULT_COLORS) {
    params.set('colors', String(settings.colors));
  }
  if (mode === 'ascii') {
    if (settings.asciiCols !== DEFAULT_ASCII_COLS)
      params.set('asciiCols', String(settings.asciiCols));
    if (settings.asciiRamp !== 'classic') params.set('ramp', settings.asciiRamp);
    if (settings.asciiColour !== 'cell') params.set('colour', settings.asciiColour);
    if (settings.asciiInvert) params.set('invert', '1');
  } else if (settings.cols !== DEFAULT_COLS) {
    params.set('cols', String(settings.cols));
  }
  if (mode === 'dither' && settings.algorithm !== DEFAULT_ALGORITHM) {
    params.set('algorithm', settings.algorithm);
  }
  if (mode !== 'ascii' && settings.edge !== 'off') params.set('edge', settings.edge);
  return params.toString();
}

// Partial settings from a query string; every field passes the same
// validators as persisted settings, unknown values are dropped silently.
export function shareParamsToPatch(search: string): Partial<Settings> {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const patch: Partial<Settings> = {};
  const mode = params.get('mode');
  if (isRenderMode(mode)) patch.mode = mode;
  const palette = params.get('palette');
  if (isPaletteId(palette)) patch.palette = palette;
  const custom = params.get('custom');
  if (custom !== null && custom.trim() !== '') patch.customHex = custom.slice(0, 8192);
  const colors = params.get('colors');
  if (colors !== null) patch.colors = clampColors(Number(colors)).value;
  const cols = params.get('cols');
  if (cols !== null) patch.cols = clampCols(Number(cols)).value;
  const asciiCols = params.get('asciiCols');
  if (asciiCols !== null) patch.asciiCols = clampAsciiCols(Number(asciiCols)).value;
  const ramp = params.get('ramp');
  if (isAsciiRampId(ramp)) patch.asciiRamp = ramp;
  const colour = params.get('colour');
  if (colour === 'mono' || colour === 'cell') patch.asciiColour = colour;
  const invert = params.get('invert');
  if (invert !== null) patch.asciiInvert = invert === '1' || invert === 'true';
  const algorithm = params.get('algorithm');
  if (isDitherAlgorithm(algorithm)) patch.algorithm = algorithm;
  const edge = params.get('edge');
  if (isEdgeKind(edge)) patch.edge = edge;
  return patch;
}

export function mergeShareParams(settings: Settings, search: string): Settings {
  if (search === '' || search === '?') return settings;
  return { ...settings, ...shareParamsToPatch(search) };
}
