import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Controls from './Controls';
import { DEFAULT_EDITS } from '../lib/edits';
import { COLS_PRESETS, MAX_COLS, MIN_COLS } from '../lib/limits';
import { DITHER_ALGORITHMS } from '../lib/dither';
import { PALETTE_IDS } from '../lib/palette';
import type { Settings } from '../types';
import '../i18n';
import i18n from '../i18n';

const baseSettings: Settings = {
  mode: 'dither',
  asciiCols: 160,
  asciiRamp: 'classic',
  asciiColour: 'cell',
  asciiInvert: false,
  customHex: '',
  cols: 100,
  cell: 8,
  palette: 'mono',
  colors: 32,
  algorithm: 'floyd',
  edge: 'off',
  locale: 'en',
  edits: { ...DEFAULT_EDITS },
};

function renderControls(settings: Partial<Settings> = {}, nativeCols: number | null = null) {
  const onChange = vi.fn();
  const utils = render(
    <Controls
      settings={{ ...baseSettings, ...settings }}
      onChange={onChange}
      nativeCols={nativeCols}
    />,
  );
  return { onChange, ...utils };
}

function openGroup(name: RegExp): void {
  const heading = screen.getByRole('button', { name });
  if (heading.getAttribute('aria-expanded') !== 'true') fireEvent.click(heading);
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

describe('Controls width', () => {
  it('keeps the slider live: one commit per tick', () => {
    const { onChange } = renderControls();
    fireEvent.change(screen.getByLabelText(/Width: /), { target: { value: '120' } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ cols: 120 });
  });

  it('stages numeric keystrokes as a draft without committing', () => {
    const { onChange } = renderControls();
    const input = screen.getByLabelText('Exact width');
    fireEvent.change(input, { target: { value: '1' } });
    fireEvent.change(input, { target: { value: '12' } });
    fireEvent.change(input, { target: { value: '150' } });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('commits the exact numeric value once on Enter', () => {
    const { onChange } = renderControls();
    const input = screen.getByLabelText('Exact width');
    fireEvent.change(input, { target: { value: '150' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ cols: 150 });
  });

  it('clamps out-of-range numeric commits to the 40-2000 window', () => {
    const { onChange } = renderControls();
    const input = screen.getByLabelText('Exact width');
    fireEvent.change(input, { target: { value: '99999' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith({ cols: MAX_COLS });
  });

  it('commits the numeric draft on blur', () => {
    const { onChange } = renderControls();
    const input = screen.getByLabelText('Exact width');
    fireEvent.change(input, { target: { value: '80' } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledWith({ cols: 80 });
  });

  it('rejects non-numeric input with a localized message and reverts on Escape', () => {
    const { onChange } = renderControls();
    const input = screen.getByLabelText('Exact width');
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByText(/between 40 and 4096/)).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByText(/between 40 and 4096/)).not.toBeInTheDocument();
  });

  it('offers bounded presets that commit in one click', () => {
    const { onChange } = renderControls();
    for (const preset of COLS_PRESETS) {
      expect(preset).toBeGreaterThanOrEqual(MIN_COLS);
      expect(preset).toBeLessThanOrEqual(MAX_COLS);
      fireEvent.click(screen.getByRole('button', { name: String(preset) }));
    }
    expect(onChange).toHaveBeenCalledTimes(COLS_PRESETS.length);
  });

  it('marks the active preset', () => {
    renderControls({ cols: 800 });
    expect(screen.getByRole('button', { name: '800' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '1600' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('commits the pixel size independently of the width', () => {
    const { onChange } = renderControls();
    fireEvent.change(screen.getByLabelText(/Pixel size: /), { target: { value: '6' } });
    expect(onChange).toHaveBeenCalledWith({ cell: 6 });
  });

  it('exposes localized width/pixel-size valuetext in EN and ES', async () => {
    renderControls();
    expect(screen.getByLabelText(/Width: /)).toHaveAttribute('aria-valuetext', '100 pixels wide');
    expect(screen.getByLabelText(/Pixel size: /)).toHaveAttribute(
      'aria-valuetext',
      '8 px per pixel',
    );
    await i18n.changeLanguage('es');
    expect(screen.getByLabelText(/Ancho: /)).toHaveAttribute(
      'aria-valuetext',
      '100 píxeles de ancho',
    );
    await i18n.changeLanguage('en');
  });
});

describe('Controls dither choices', () => {
  it('offers every documented algorithm and commits a selection', () => {
    const { onChange } = renderControls();
    const select = screen.getByLabelText('Dithering algorithm') as HTMLSelectElement;
    const values = Array.from(select.options).map((option) => option.value);
    expect(values).toEqual([...DITHER_ALGORITHMS]);
    fireEvent.change(select, { target: { value: 'atkinson' } });
    expect(onChange).toHaveBeenCalledWith({ algorithm: 'atkinson' });
  });

  it('explains the selected algorithm and updates the hint', () => {
    renderControls();
    expect(screen.getByText(/photo default: faithful tone, organic grain/i)).toBeInTheDocument();
    expect(screen.getByText('Floyd-Steinberg')).toBeInTheDocument();
  });

  it('offers every palette with a swatch and commits a selection', () => {
    const { onChange } = renderControls();
    const group = screen.getByRole('radiogroup', { name: 'Palette' });
    const radios = within(group).getAllByRole('radio');
    expect(radios).toHaveLength(PALETTE_IDS.length);
    const gameboy = within(group).getByRole('radio', { name: /Game Boy/ }) as HTMLInputElement;
    fireEvent.click(gameboy);
    expect(onChange).toHaveBeenCalledWith({ palette: 'gameboy' });
  });

  it('renders the exact palette colours as swatches', () => {
    const { container } = renderControls();
    const chips = Array.from(container.querySelectorAll('.palette-swatch-chip')).map(
      (chip) => (chip as HTMLElement).style.background,
    );
    // original (8 swatch colors) + mono (2) + paper (2) + amber (2) + cyan (2)
    // + zine (3) + gameboy (4) + pico8 (16) + custom fallback duo (2 empty hex).
    expect(chips).toHaveLength(41);
    expect(chips[0]).toContain('18, 18, 22');
  });

  it('exposes the adaptive color count only for the original palette', () => {
    const { onChange, rerender } = renderControls({ palette: 'original' });
    const select = screen.getByLabelText(/Colors: /) as HTMLSelectElement;
    expect(select.value).toBe('32');
    fireEvent.change(select, { target: { value: '64' } });
    expect(onChange).toHaveBeenCalledWith({ colors: 64 });

    rerender(<Controls settings={{ ...baseSettings, palette: 'mono' }} onChange={onChange} />);
    expect(screen.queryByLabelText(/Colors: /)).not.toBeInTheDocument();
  });

  it('offers the source-resolution preset when the image width is known', () => {
    const { onChange } = renderControls({ cols: 800 }, 683);
    fireEvent.click(screen.getByRole('button', { name: 'Source 683' }));
    expect(onChange).toHaveBeenCalledWith({ cols: 683 });
  });

  it('offers the three look presets and commits every lever at once', () => {
    const { onChange } = renderControls({
      palette: 'original',
      colors: 32,
      algorithm: 'floyd',
    });
    const group = screen.getByRole('group', { name: 'Look' });
    expect(within(group).getByRole('button', { name: 'Photo dither' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    fireEvent.click(within(group).getByRole('button', { name: 'Duotone screen' }));
    expect(onChange).toHaveBeenCalledWith({
      palette: 'original',
      colors: 2,
      algorithm: 'bayer8',
    });
  });

  it('commits dither and edge choices without touching unrelated settings', () => {
    const { onChange } = renderControls();
    fireEvent.change(screen.getByLabelText('Dithering algorithm'), {
      target: { value: 'bayer8' },
    });
    const algorithmPatch = onChange.mock.calls[0]?.[0] as Partial<Settings>;
    expect(algorithmPatch).toEqual({ algorithm: 'bayer8' });

    fireEvent.change(screen.getByLabelText('Edges'), { target: { value: 'sobel' } });
    const edgePatch = onChange.mock.calls[1]?.[0] as Partial<Settings>;
    expect(edgePatch).toEqual({ edge: 'sobel' });
  });

  it('keeps EN/ES parity for the dither strings', () => {
    const keysOf = (value: unknown, prefix = ''): string[] => {
      if (typeof value !== 'object' || value === null) return [prefix];
      return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
        keysOf(child, prefix ? `${prefix}.${key}` : key),
      );
    };
    const en = i18n.getResourceBundle('en', 'editor') as Record<string, unknown>;
    const es = i18n.getResourceBundle('es', 'editor') as Record<string, unknown>;
    expect(keysOf(es).sort()).toEqual(keysOf(en).sort());
    for (const algorithm of DITHER_ALGORITHMS) {
      expect(i18n.getResource('en', 'editor', `algorithms.${algorithm}`)).toBeTruthy();
      expect(i18n.getResource('es', 'editor', `algorithms.${algorithm}`)).toBeTruthy();
      expect(i18n.getResource('en', 'editor', `algorithmHints.${algorithm}`)).toBeTruthy();
      expect(i18n.getResource('es', 'editor', `algorithmHints.${algorithm}`)).toBeTruthy();
    }
    for (const palette of PALETTE_IDS) {
      expect(i18n.getResource('en', 'editor', `palettes.${palette}`)).toBeTruthy();
      expect(i18n.getResource('es', 'editor', `palettes.${palette}`)).toBeTruthy();
    }
  });
});

describe('Controls image edits', () => {
  it('commits tonal slider moves through the edits patch', () => {
    const { onChange } = renderControls();
    fireEvent.change(screen.getByLabelText(/Brightness: /), { target: { value: '25' } });
    expect(onChange).toHaveBeenCalledWith({ edits: { ...DEFAULT_EDITS, brightness: 25 } });
  });

  it('commits rotate, flips, invert, and background without touching other edits', () => {
    const { onChange } = renderControls();
    openGroup(/Image edits/);
    fireEvent.click(screen.getByRole('radio', { name: /Rotation 90°/ }));
    expect(onChange).toHaveBeenCalledWith({ edits: { ...DEFAULT_EDITS, rotate: 90 } });

    fireEvent.click(screen.getByLabelText('Flip horizontal'));
    expect(onChange).toHaveBeenCalledWith({ edits: { ...DEFAULT_EDITS, flipH: true } });

    fireEvent.click(screen.getByLabelText('Invert colors'));
    expect(onChange).toHaveBeenCalledWith({ edits: { ...DEFAULT_EDITS, invert: true } });

    fireEvent.click(screen.getByRole('radio', { name: 'White' }));
    expect(onChange).toHaveBeenCalledWith({ edits: { ...DEFAULT_EDITS, background: 'white' } });
  });

  it('commits crop percentages and resets all edits in one patch', () => {
    const { onChange } = renderControls();
    openGroup(/Image edits/);
    fireEvent.change(screen.getByLabelText('Crop left'), { target: { value: '10' } });
    expect(onChange).toHaveBeenCalledWith({
      edits: { ...DEFAULT_EDITS, crop: { x: 0.1, y: 0, w: 1, h: 1 } },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Reset image edits' }));
    expect(onChange).toHaveBeenCalledWith({ edits: { ...DEFAULT_EDITS } });
  });

  it('no longer offers the character-aspect control', () => {
    renderControls();
    openGroup(/Image edits/);
    expect(screen.queryByLabelText(/Character aspect/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/aspect/i)).not.toBeInTheDocument();
  });
});
