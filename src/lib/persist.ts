// Settings-only persistence. Image bytes are NEVER written to storage
// (privacy scope). Key contract: pixeldesign.settings.v1.
//
// The stored shape changes with the dither migrations (no ramp/mode/glow; now
// an adaptive colour count), and old payloads sanitize field by field, so a
// returning visitor keeps the settings that still exist (width, pixel size,
// locale, edits) and gets the current defaults for the rest.
//
// Migration note: a payload written before the colour default has no `colors`
// field. Its `mono` value cannot be told apart from the old default, so it
// migrates to the current default palette (colour) instead of silently keeping
// the palette the user is complaining about. Payloads from this build always
// carry `colors`, so an explicit mono choice survives.

import type { Settings } from '../types';
import { isDitherAlgorithm, isEdgeKind } from './dither';
import { DEFAULT_EDITS, sanitizeEdits } from './edits';
import { clampCell, clampCols, MAX_CELL, MAX_COLS, MIN_CELL, MIN_COLS } from './limits';
import { DEFAULT_COLORS, DEFAULT_PALETTE, clampColors, isPaletteId } from './palette';
import { clampAsciiCols, DEFAULT_ASCII_COLS, isAsciiRampId, isRenderMode } from './modes';

export const SETTINGS_KEY = 'pixeldesign.settings.v1';

export const DEFAULT_SETTINGS: Settings = {
  mode: 'dither',
  asciiCols: DEFAULT_ASCII_COLS,
  asciiRamp: 'classic',
  asciiColour: 'cell',
  asciiInvert: false,
  // Native-resolution default: on load the raster adopts the edited source
  // width, so this value only seeds a session before an image is chosen.
  cols: 800,
  cell: 1,
  palette: DEFAULT_PALETTE,
  colors: DEFAULT_COLORS,
  customHex: '',
  // Ordered screen by default: the print/dither look is a visible, regular
  // pattern, and the adaptive palette supplies the inks.
  algorithm: 'bayer8',
  edge: 'off',
  locale: 'en',
  edits: { ...DEFAULT_EDITS },
};

function sanitize(raw: Partial<Settings>): Settings {
  const cols = clampCols(typeof raw.cols === 'number' ? raw.cols : DEFAULT_SETTINGS.cols);
  const cell = clampCell(typeof raw.cell === 'number' ? raw.cell : DEFAULT_SETTINGS.cell);
  const colors = clampColors(typeof raw.colors === 'number' ? raw.colors : DEFAULT_COLORS);
  // Old-build payload: no colors field, and the palette is the old default.
  const legacyPalette = raw.colors === undefined && raw.palette === 'mono';
  return {
    cols: cols.clamped ? Math.min(Math.max(cols.value, MIN_COLS), MAX_COLS) : cols.value,
    cell: cell.clamped ? Math.min(Math.max(cell.value, MIN_CELL), MAX_CELL) : cell.value,
    // Unknown palettes/algorithms demote to the documented defaults instead of
    // rendering a fallback silently switched mid-session.
    mode: isRenderMode(raw.mode) ? raw.mode : 'dither',
    asciiCols: clampAsciiCols(
      typeof raw.asciiCols === 'number' ? raw.asciiCols : DEFAULT_ASCII_COLS,
    ).value,
    asciiRamp: isAsciiRampId(raw.asciiRamp) ? raw.asciiRamp : 'classic',
    asciiColour: raw.asciiColour === 'mono' ? 'mono' : 'cell',
    asciiInvert: raw.asciiInvert === true,
    palette: legacyPalette || !isPaletteId(raw.palette) ? DEFAULT_PALETTE : raw.palette,
    colors: colors.value,
    customHex: typeof raw.customHex === 'string' ? raw.customHex.slice(0, 8192) : '',
    algorithm: isDitherAlgorithm(raw.algorithm) ? raw.algorithm : DEFAULT_SETTINGS.algorithm,
    edge: isEdgeKind(raw.edge) ? raw.edge : 'off',
    locale: raw.locale === 'es' ? 'es' : 'en',
    edits: sanitizeEdits(raw.edits),
  };
}

export function sanitizeSettings(raw: Partial<Settings>): Settings {
  return sanitize(raw);
}

export function loadSettings(storage: Storage | undefined = undefined): Settings {
  const store = storage ?? (typeof localStorage === 'undefined' ? undefined : localStorage);
  if (!store) return { ...DEFAULT_SETTINGS };
  try {
    const raw = store.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return sanitize(JSON.parse(raw) as Partial<Settings>);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: Settings, storage: Storage | undefined = undefined): void {
  const store = storage ?? (typeof localStorage === 'undefined' ? undefined : localStorage);
  if (!store) return;
  try {
    const {
      mode,
      asciiCols,
      asciiRamp,
      asciiColour,
      asciiInvert,
      cols,
      cell,
      palette,
      colors,
      customHex,
      algorithm,
      edge,
      locale,
      edits,
    } = settings;
    store.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        mode,
        asciiCols,
        asciiRamp,
        asciiColour,
        asciiInvert,
        cols,
        cell,
        palette,
        colors,
        customHex,
        algorithm,
        edge,
        locale,
        edits,
      }),
    );
  } catch {
    // Storage full or unavailable: settings simply do not persist.
  }
}
