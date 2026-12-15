import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Export from './Export';
import type { ConvertFrame } from '../lib/dither';
import { downloadDitherPng } from '../lib/pngExport';
import '../i18n';

vi.mock('../lib/pngExport', () => ({
  downloadDitherPng: vi.fn(async () => undefined),
}));

const FRAME: ConvertFrame = {
  width: 4,
  height: 2,
  levels: 2,
  indices: Uint8Array.from([0, 1, 0, 1, 1, 0, 1, 0]),
};

function renderExport(overrides: Partial<Parameters<typeof Export>[0]> = {}) {
  const onStatus = vi.fn();
  const utils = render(<Export frame={FRAME} palette="mono" onStatus={onStatus} {...overrides} />);
  return { onStatus, ...utils };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('Export', () => {
  it('exposes a labeled group with one accessible action', () => {
    renderExport();
    expect(screen.getByRole('group', { name: 'Export' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download PNG' })).toBeEnabled();
  });

  it('labels the group and its action in Spanish', async () => {
    const { default: i18n } = await import('../i18n');
    await act(async () => {
      await i18n.changeLanguage('es');
    });
    try {
      renderExport();
      expect(screen.getByRole('group', { name: 'Exportar' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Descargar PNG' })).toBeEnabled();
    } finally {
      await act(async () => {
        await i18n.changeLanguage('en');
      });
    }
  });

  it('has EN/ES strings for the export actions and states', async () => {
    const { default: i18n } = await import('../i18n');
    for (const key of ['heading', 'png', 'shortPng', 'busy', 'rendering', 'done']) {
      expect(i18n.getResource('en', 'editor', `export.${key}`)).toBeTruthy();
      expect(i18n.getResource('es', 'editor', `export.${key}`)).toBeTruthy();
    }
  });

  it('has PNG error strings in EN and ES', async () => {
    const { default: i18n } = await import('../i18n');
    expect(i18n.getResource('en', 'errors', 'pngFail')).toContain('PNG export failed');
    expect(i18n.getResource('es', 'errors', 'pngFail')).toContain('exportación PNG');
  });

  it('downloads the dithered frame and reports completion', async () => {
    const { onStatus } = renderExport();
    fireEvent.click(screen.getByRole('button', { name: 'Download PNG' }));
    await waitFor(() => expect(downloadDitherPng).toHaveBeenCalledTimes(1));
    expect(downloadDitherPng).toHaveBeenCalledWith(
      'dither.png',
      FRAME,
      'mono',
      expect.any(Function),
    );
    await waitFor(() => expect(onStatus).toHaveBeenCalledWith('PNG downloaded.'));
  });

  it('reports PNG failures with the PNG key', async () => {
    vi.mocked(downloadDitherPng).mockRejectedValueOnce(new Error('boom'));
    const { onStatus } = renderExport();
    fireEvent.click(screen.getByRole('button', { name: 'Download PNG' }));
    await waitFor(() => expect(onStatus).toHaveBeenCalledWith('PNG export failed. Try again.'));
  });

  it('forwards the selected palette to the exporter', async () => {
    renderExport({ palette: 'gameboy' });
    fireEvent.click(screen.getByRole('button', { name: 'Download PNG' }));
    await waitFor(() => expect(downloadDitherPng).toHaveBeenCalledTimes(1));
    expect(downloadDitherPng).toHaveBeenCalledWith(
      'dither.png',
      FRAME,
      'gameboy',
      expect.any(Function),
    );
  });

  it('abandons an export if its frame becomes stale while the chunk loads', async () => {
    const { rerender, onStatus } = renderExport();
    fireEvent.click(screen.getByRole('button', { name: 'Download PNG' }));
    rerender(
      <Export
        frame={{ ...FRAME, indices: Uint8Array.from([1, 1, 1, 1, 0, 0, 0, 0]) }}
        palette="mono"
        onStatus={onStatus}
      />,
    );
    await waitFor(() => expect(onStatus).toHaveBeenCalled());
    // The stale request never reaches the downloader, and no success is reported.
    expect(downloadDitherPng).not.toHaveBeenCalled();
    expect(onStatus).not.toHaveBeenCalledWith('PNG downloaded.');
  });

  it('reports each observable phase and keeps the indeterminate bar until it settles', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(downloadDitherPng).mockImplementationOnce(() => gate);
    const { onStatus } = renderExport();
    fireEvent.click(screen.getByRole('button', { name: 'Download PNG' }));

    await waitFor(() =>
      expect(screen.getByTestId('export-progress')).toHaveAttribute('aria-label', 'Preparing PNG…'),
    );
    await waitFor(() =>
      expect(screen.getByTestId('export-progress')).toHaveAttribute('aria-label', 'Rendering PNG…'),
    );
    expect(onStatus).toHaveBeenCalledWith('Preparing PNG…');
    expect(onStatus).toHaveBeenCalledWith('Rendering PNG…');
    await act(async () => {
      release();
      await gate;
    });
    await waitFor(() => expect(screen.queryByTestId('export-progress')).not.toBeInTheDocument());
  });

  it('disables the action while the PNG export runs', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(downloadDitherPng).mockImplementationOnce(() => gate);
    renderExport();
    fireEvent.click(screen.getByRole('button', { name: 'Download PNG' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Download PNG' })).toBeDisabled(),
    );
    await act(async () => {
      release();
      await gate;
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Download PNG' })).toBeEnabled());
  });

  it('disables the action without a frame', () => {
    renderExport({ frame: null });
    expect(screen.getByRole('button', { name: 'Download PNG' })).toBeDisabled();
  });
});
