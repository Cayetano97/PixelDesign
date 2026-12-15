import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, SETTINGS_KEY, loadSettings, saveSettings } from './persist';
import { DEFAULT_EDITS } from './edits';
import type { Settings } from '../types';

function memoryStore(initial?: Record<string, string>): Storage {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

const custom: Settings = {
  mode: 'dither',
  asciiCols: 160,
  asciiRamp: 'classic',
  asciiColour: 'cell',
  asciiInvert: false,
  customHex: '',
  cols: 150,
  cell: 6,
  palette: 'gameboy',
  colors: 64,
  algorithm: 'atkinson',
  edge: 'sobel',
  locale: 'es',
  edits: { ...DEFAULT_EDITS, brightness: 20, rotate: 90 },
};

describe('settings persistence', () => {
  it('round-trips settings under the versioned key', () => {
    const store = memoryStore();
    saveSettings(custom, store);
    expect(store.getItem(SETTINGS_KEY)).toContain('"cols":150');
    expect(store.getItem(SETTINGS_KEY)).toContain('"palette":"gameboy"');
    expect(loadSettings(store)).toEqual(custom);
  });

  it('stores settings only, never image bytes', () => {
    const store = memoryStore();
    saveSettings(custom, store);
    const keys = Object.keys(JSON.parse(store.getItem(SETTINGS_KEY) ?? '{}') as object);
    expect(keys.sort()).toEqual([
      'algorithm',
      'asciiColour',
      'asciiCols',
      'asciiInvert',
      'asciiRamp',
      'cell',
      'colors',
      'cols',
      'customHex',
      'edge',
      'edits',
      'locale',
      'mode',
      'palette',
    ]);
  });

  it('falls back to defaults on corrupt or missing data', () => {
    expect(loadSettings(memoryStore())).toEqual(DEFAULT_SETTINGS);
    expect(loadSettings(memoryStore({ [SETTINGS_KEY]: 'not-json' }))).toEqual(DEFAULT_SETTINGS);
  });

  it('sanitizes out-of-range values on load', () => {
    const store = memoryStore({
      [SETTINGS_KEY]: JSON.stringify({
        ...custom,
        cols: 9000,
        cell: 99,
        colors: 999,
        locale: 'fr',
      }),
    });
    expect(loadSettings(store)).toEqual({
      ...custom,
      cols: 4096,
      cell: 8,
      colors: 256,
      locale: 'en',
    });
  });

  it('demotes unknown palette and algorithm ids to the dither defaults', () => {
    const store = memoryStore({
      [SETTINGS_KEY]: JSON.stringify({ ...custom, palette: 'neon', algorithm: 'ordered' }),
    });
    expect(loadSettings(store)).toEqual({
      ...custom,
      palette: 'original',
      algorithm: 'bayer8',
    });
  });

  it('migrates a pre-dither payload field by field', () => {
    // The ASCII-era payload carried ramp/mode/glow/customRamp/dither; those
    // keys must be ignored while cols/cell/locale/edits survive.
    const legacy = {
      cols: custom.cols,
      cell: custom.cell,
      ramp: 'ext',
      mode: 'ansi',
      locale: custom.locale,
      glow: 40,
      customRamp: '%@',
      dither: 'bayer',
      edits: { rotate: 90 },
    };
    const store = memoryStore({ [SETTINGS_KEY]: JSON.stringify(legacy) });
    expect(loadSettings(store)).toEqual({
      mode: 'dither',
      asciiCols: 160,
      asciiRamp: 'classic',
      asciiColour: 'cell',
      asciiInvert: false,
      customHex: '',
      cols: custom.cols,
      cell: custom.cell,
      palette: 'original',
      colors: 8,
      algorithm: 'bayer8',
      edge: 'off',
      locale: custom.locale,
      edits: { ...DEFAULT_EDITS, rotate: 90 },
    });
  });

  it('migrates the old mono default to the color default, but keeps a new mono choice', () => {
    // Pre-color payload: no colors field, palette mono == the old default.
    const legacyMono = memoryStore({
      [SETTINGS_KEY]: JSON.stringify({
        cols: 800,
        cell: 1,
        palette: 'mono',
        algorithm: 'floyd',
        edge: 'off',
        locale: 'en',
        edits: { ...DEFAULT_EDITS },
      }),
    });
    expect(loadSettings(legacyMono).palette).toBe('original');
    expect(loadSettings(legacyMono).colors).toBe(8);

    // Current-build payload: colors present, so an explicit mono survives.
    const explicitMono = memoryStore({
      [SETTINGS_KEY]: JSON.stringify({ ...custom, palette: 'mono', colors: 32 }),
    });
    expect(loadSettings(explicitMono).palette).toBe('mono');
  });

  it('keeps a valid edge and drops an unknown one', () => {
    const kept = memoryStore({
      [SETTINGS_KEY]: JSON.stringify({ ...custom, edge: 'sobel' }),
    });
    expect(loadSettings(kept).edge).toBe('sobel');
    const dropped = memoryStore({
      [SETTINGS_KEY]: JSON.stringify({ ...custom, edge: 'canny' }),
    });
    expect(loadSettings(dropped).edge).toBe('off');
  });

  it('round-trips edit values only and sanitizes out-of-range edits on load', () => {
    const store = memoryStore();
    saveSettings(custom, store);
    expect(loadSettings(store).edits).toEqual(custom.edits);
    const dirty = memoryStore({
      [SETTINGS_KEY]: JSON.stringify({
        ...custom,
        edits: { brightness: 500, rotate: 45, background: 'neon' },
      }),
    });
    expect(loadSettings(dirty).edits).toEqual({ ...DEFAULT_EDITS, brightness: 100 });
  });
});
