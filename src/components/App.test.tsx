import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import { computeRows } from '../lib/dither';
import { createSyncBackend, type BackendHandle, type ConvertBackend } from '../lib/convertClient';
import { fitCols, fitZoom } from '../lib/fit';
import { MAX_COLS, MIN_COLS } from '../lib/limits';
import { bitmapToImageData, loadImageFile, type LoadedImage } from '../lib/images';
import { CONVERSION_DEBOUNCE_MS, FIT_DEBOUNCE_MS } from '../lib/timing';
import type { ConvertResponse } from '../types';
import '../i18n';
import i18n from '../i18n';

const fixtures = vi.hoisted(() => ({ downscaled: false }));

// One RGBA sample per output pixel (the dither contract): the proxy is exactly
// cols × rows, filled white so error diffusion has a deterministic result.
const readbackFor = vi.hoisted(
  () =>
    (_bitmap?: unknown, target?: { cols: number; rows: number }): ImageData => {
      if (!target) {
        return {
          width: 8,
          height: 4,
          data: new Uint8ClampedArray(8 * 4 * 4).fill(255),
          colorSpace: 'srgb',
        };
      }
      const width = Math.max(1, Math.floor(target.cols));
      const height = Math.max(1, Math.floor(target.rows));
      return {
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4).fill(255),
        colorSpace: 'srgb',
      };
    },
);

vi.mock('../lib/images', () => ({
  loadImageFile: vi.fn(async () => ({
    bitmap: { close: vi.fn(), width: 8, height: 4 },
    width: 8,
    height: 4,
    downscaled: fixtures.downscaled,
  })),
  bitmapToImageData: vi.fn(readbackFor),
  isPixelBufferDetached: vi.fn(
    (pixels: { data: { buffer: ArrayBufferLike } }) => pixels.data.buffer.byteLength === 0,
  ),
  isAnimatedCandidate: vi.fn((file: File) => {
    const type = file.type.toLowerCase();
    if (type === 'image/gif' || type === 'image/webp') return true;
    const name = file.name.toLowerCase();
    return name.endsWith('.gif') || name.endsWith('.webp');
  }),
}));

function renderApp() {
  return render(
    <App createBackend={() => ({ backend: createSyncBackend(), dispose: () => undefined })} />,
  );
}

// The edited path only (default edits use the plain readback). Invert flips
// the white fixture to black, so an edit visibly moves the frame.
vi.mock('../lib/edits', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/edits')>();
  return {
    ...actual,
    editedBitmapToImageData: vi.fn(
      (_bitmap: unknown, cols: number, edits: { invert?: boolean }) => {
        const width = Math.max(1, Math.floor(cols));
        const height = Math.max(1, computeRows(8, 4, width));
        const data = new Uint8ClampedArray(width * height * 4);
        data.fill(edits.invert ? 0 : 255);
        for (let i = 3; i < data.length; i += 4) data[i] = 255;
        return { width, height, data };
      },
    ),
  };
});

function makeLoadedImage(width = 8, height = 4, downscaled = fixtures.downscaled): LoadedImage {
  return {
    bitmap: { close: vi.fn(), width, height } as unknown as ImageBitmap,
    width,
    height,
    downscaled,
  };
}

async function uploadPng(name = 'white.png') {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File(['x'], name, { type: 'image/png' });
  fireEvent.change(input, { target: { files: [file] } });
  await screen.findByTestId('dither-canvas');
}

// Settled statusbar text for the mocked 8×4 fixture at a given width.
function settledStatus(cols: number): string {
  return `Preview updated: ${cols} × ${computeRows(8, 4, cols)} pixels.`;
}

// Shipped defaults: the raster adopts the edited source width on load. The
// 8×4 fixture clamps to the 40-dot floor, and jsdom reports an unmeasured
// stage (clientWidth 0), so the native floor wins: 40 dots at 1 CSS px.
const DEFAULT_COLS = 40;
const DEFAULT_CELL = 1;

// The canvas' pinned CSS width is its frame width × pixel size, so it is the
// observable identity of the frame currently on screen.
function paintedWidth(): string {
  return (screen.getByTestId('dither-canvas') as HTMLCanvasElement).style.width;
}

// Deferred backend driver for the pending-layer tests: a conversion settles
// only when the test resolves it, so pending states stay observable.
function makeDeferredBackend(): {
  backend: ConvertBackend;
  pending: Array<{
    req: Parameters<ConvertBackend>[0];
    resolve: (response: ConvertResponse) => void;
  }>;
  complete: (index: number, value: 0 | 1) => void;
} {
  const pending: Array<{
    req: Parameters<ConvertBackend>[0];
    resolve: (response: ConvertResponse) => void;
  }> = [];
  return {
    backend: (req) => new Promise((resolve) => pending.push({ req, resolve })),
    pending,
    complete: (index, value) => {
      const request = pending[index];
      if (!request) throw new Error(`Missing conversion ${index}`);
      // The colour default asks for an adaptive palette; a frame without one
      // is rejected by the app, so the fixture answers with a two-colour one.
      const adaptive =
        request.req.colors !== undefined ? Uint8Array.from([10, 10, 10, 242, 240, 235]) : undefined;
      request.resolve({
        id: request.req.id,
        width: request.req.width,
        height: request.req.height,
        levels: adaptive ? 2 : request.req.levels,
        indices: new Uint8Array(request.req.width * request.req.height).fill(value),
        palette: adaptive,
      });
    },
  };
}

// Renders the app on a deferred backend and settles the initial conversion,
// leaving a frame on screen for the reconvert assertions.
async function renderWithDeferredBackend(): Promise<ReturnType<typeof makeDeferredBackend>> {
  const driver = makeDeferredBackend();
  render(<App createBackend={() => ({ backend: driver.backend, dispose: vi.fn() })} />);
  fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
    target: { files: [new File(['x'], 'white.png', { type: 'image/png' })] },
  });
  await waitFor(() => expect(driver.pending).toHaveLength(1));
  driver.complete(0, 1);
  await screen.findByTestId('dither-canvas');
  return driver;
}

type ROCallback = () => void;
function stubResizeObserver(): { fire: () => void } {
  // A real ResizeObserver notifies every live observer. The app owns more than
  // one (stage auto-fit in App, contain-fit in Preview), so a single
  // latest-callback slot would silently drop the other observer's notification.
  const callbacks = new Set<ROCallback>();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private readonly callback: ROCallback;
      constructor(callback: ROCallback) {
        this.callback = callback;
        callbacks.add(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        callbacks.delete(this.callback);
      }
    },
  );
  return { fire: () => callbacks.forEach((cb) => cb()) };
}

// jsdom's clientWidth is 0 → fitCols returns null → fit skipped. Tests that
// exercise auto-fit override clientWidth on the live main.viewport instance.
function setViewportWidth(read: () => number): void {
  Object.defineProperty(screen.getByRole('main'), 'clientWidth', {
    configurable: true,
    get: read,
  });
}

// Records every distinct text value an element takes, so "only the settled
// status was announced" can be proven instead of inferred from the final text.
function trackTextChanges(el: Element): { history: string[]; stop: () => void } {
  const history: string[] = [el.textContent ?? ''];
  const record = (value: string): void => {
    if (history[history.length - 1] !== value) history.push(value);
  };
  const observer = new MutationObserver((records) => {
    for (const mutation of records) {
      if (mutation.type === 'characterData' && mutation.oldValue !== null) {
        record(mutation.oldValue);
      }
    }
    record(el.textContent ?? '');
  });
  observer.observe(el, {
    characterData: true,
    characterDataOldValue: true,
    childList: true,
    subtree: true,
  });
  return { history, stop: () => observer.disconnect() };
}

function trackLiveRegionText(): { history: string[]; stop: () => void } {
  return trackTextChanges(screen.getByTestId('status'));
}

describe('App integration', () => {
  beforeEach(async () => {
    localStorage.clear();
    fixtures.downscaled = false;
    vi.mocked(loadImageFile).mockReset();
    vi.mocked(loadImageFile).mockImplementation(async () => makeLoadedImage());
    vi.mocked(bitmapToImageData).mockClear();
    await i18n.changeLanguage('en');
  });

  it('converts an upload into a dithered canvas and announces status', async () => {
    renderApp();
    await uploadPng();
    expect(screen.getByTestId('dither-canvas')).toBeInTheDocument();
    // A raster has no text alternative: the ASCII-era hidden <pre> is gone.
    expect(document.querySelector('pre')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('status').textContent).toMatch(/pixels/));
  });

  it('announces the downscale notice for over-limit images', async () => {
    fixtures.downscaled = true;
    renderApp();
    await uploadPng();
    expect(await screen.findByText(/exceeded limits/)).toBeInTheDocument();
  });

  it('falls back to sync conversion when the worker backend rejects', async () => {
    const failing: ConvertBackend = vi.fn().mockRejectedValue(new Error('worker boom'));
    render(<App createBackend={() => ({ backend: failing, dispose: () => undefined })} />);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(['x'], 'puppy.jpg', { type: 'image/jpeg' })] },
    });
    // Without the sync fallback this times out: frame stays null forever.
    await screen.findByTestId('dither-canvas');
    expect(failing).toHaveBeenCalled();
  });

  it('re-reads the pixel proxy when the worker transfer neuters the buffer', async () => {
    const readback = vi.mocked(bitmapToImageData);
    readback.mockClear();
    const detached = {
      width: 100,
      height: 50,
      data: new Uint8ClampedArray(0),
    } as unknown as ImageData;
    readback.mockImplementationOnce(() => detached);
    readback.mockImplementation(readbackFor);
    try {
      const failing: ConvertBackend = vi.fn().mockRejectedValue(new Error('worker boom'));
      render(<App createBackend={() => ({ backend: failing, dispose: () => undefined })} />);
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(input, {
        target: { files: [new File(['x'], 'puppy.jpg', { type: 'image/jpeg' })] },
      });
      // Without the re-read this times out: the retry would reuse neutered
      // bytes and never produce a frame.
      await screen.findByTestId('dither-canvas');
      expect(failing).toHaveBeenCalled();
      expect(readback.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      readback.mockImplementation(readbackFor);
    }
  });

  it('converts without requestAnimationFrame (no rAF gate on scheduling)', async () => {
    // Starved rAF (background/headless tab): the callback never fires.
    const rafStub = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((() => 0) as unknown as typeof requestAnimationFrame);
    try {
      renderApp();
      await uploadPng();
      expect(screen.getByTestId('dither-canvas')).toBeInTheDocument();
    } finally {
      rafStub.mockRestore();
    }
  });

  it('announces a translated error instead of stalling when pixels cannot be read', async () => {
    const readback = vi.mocked(bitmapToImageData);
    readback.mockImplementation(() => {
      throw new Error('2d context unavailable');
    });
    try {
      renderApp();
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(input, {
        target: { files: [new File(['x'], 'puppy.jpg', { type: 'image/jpeg' })] },
      });
      await waitFor(() =>
        expect(screen.getByTestId('status').textContent).toMatch(/Conversion failed/),
      );
      expect(screen.queryByTestId('dither-canvas')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Spanish' }));
      await waitFor(() =>
        expect(screen.getByTestId('status').textContent).toMatch(/conversión falló/i),
      );
    } finally {
      readback.mockImplementation(readbackFor);
    }
  });

  it('shows a visible preview error when pixels cannot be read', async () => {
    const readback = vi.mocked(bitmapToImageData);
    readback.mockImplementation(() => {
      throw new Error('2d context unavailable');
    });
    try {
      renderApp();
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(input, {
        target: { files: [new File(['x'], 'puppy.jpg', { type: 'image/jpeg' })] },
      });
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(/Conversion failed/);
      expect(screen.queryByTestId('dither-canvas')).not.toBeInTheDocument();
    } finally {
      readback.mockImplementation(readbackFor);
    }
  });

  it('rejects non-image files with a distinct unsupported-format error', async () => {
    renderApp();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(['x'], 'notes.txt', { type: 'text/plain' })] },
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Unsupported image format/);
    expect(screen.queryByTestId('dither-canvas')).not.toBeInTheDocument();
  });

  it('loads a pasted image via clipboardData reusing the file path', async () => {
    renderApp();
    const panel = screen.getByRole('region', { name: 'Preview' });
    const file = new File(['x'], 'pasted.png', { type: 'image/png' });
    fireEvent.paste(panel, { clipboardData: { files: [file], items: [] } });
    await screen.findByTestId('dither-canvas');
    expect(vi.mocked(loadImageFile)).toHaveBeenCalled();
  });

  it('surfaces the first-frame notice for animated candidates', async () => {
    renderApp();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(['x'], 'anim.gif', { type: 'image/gif' })] },
    });
    await screen.findByTestId('dither-canvas');
    expect(await screen.findByText(/only the first frame is used/i)).toBeInTheDocument();
  });

  it('rejects excessive output before creating a pixel proxy and localizes recovery', async () => {
    renderApp();
    await uploadPng();
    // A 2000 × 4096 source loads at its native width; raising the width to the
    // 4096 ceiling would derive 8388 rows: past the 16.7M-pixel budget.
    vi.mocked(loadImageFile).mockResolvedValueOnce(makeLoadedImage(2000, 4096));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(['x'], 'tall.png', { type: 'image/png' })] },
    });
    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toMatch(/2000 × 4096 pixels/),
    );
    vi.mocked(bitmapToImageData).mockClear();

    const width = screen.getByRole('spinbutton', { name: 'Exact width' });
    fireEvent.change(width, { target: { value: '4096' } });
    fireEvent.keyDown(width, { key: 'Enter' });

    expect(await screen.findByRole('alert')).toHaveTextContent(/too many output pixels/i);
    expect(bitmapToImageData).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Download PNG' })).toBeDisabled();
    expect(screen.getByTestId('dither-canvas')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Spanish' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        /demasiados píxeles de salida.*Recórtala/i,
      ),
    );
  });

  it('keeps the displayed frame during reconversion but rejects stale conversion and export', async () => {
    const { pending, complete } = await renderWithDeferredBackend();
    await waitFor(() => expect(paintedWidth()).toBe(`${DEFAULT_COLS * DEFAULT_CELL}px`));
    const painted = paintedWidth();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Download PNG' })).toBeEnabled());

    fireEvent.change(document.querySelector('#cols-range') as HTMLInputElement, {
      target: { value: '64' },
    });
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(screen.getByTestId('dither-canvas')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download PNG' })).toBeDisabled();
    expect(paintedWidth()).toBe(painted);

    fireEvent.change(document.querySelector('#cols-range') as HTMLInputElement, {
      target: { value: '80' },
    });
    await new Promise((resolve) => setTimeout(resolve, CONVERSION_DEBOUNCE_MS + 30));
    complete(1, 0);
    await waitFor(() => expect(pending).toHaveLength(3));
    expect(paintedWidth()).toBe(painted);
    expect(screen.getByRole('button', { name: 'Download PNG' })).toBeDisabled();

    complete(2, 1);
    await waitFor(() => expect(paintedWidth()).toBe(`${80 * DEFAULT_CELL}px`));
    expect(screen.getByRole('button', { name: 'Download PNG' })).toBeEnabled();
  });

  it('closes a late decoded bitmap after a pending replacement is cleared', async () => {
    renderApp();
    await uploadPng();
    let resolveLoad!: (loaded: LoadedImage) => void;
    vi.mocked(loadImageFile).mockImplementationOnce(
      () => new Promise((resolve) => (resolveLoad = resolve)),
    );
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(['x'], 'pending.png', { type: 'image/png' })] },
    });
    expect(screen.getByRole('button', { name: 'Download PNG' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove image' }));

    const stale = makeLoadedImage(16, 8);
    resolveLoad(stale);
    await waitFor(() => expect(stale.bitmap.close).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Choose image' })).toBeInTheDocument();
    expect(screen.queryByTestId('dither-canvas')).not.toBeInTheDocument();
  });

  it('closes a decoded bitmap that resolves after unmount', async () => {
    let resolveLoad!: (loaded: LoadedImage) => void;
    vi.mocked(loadImageFile).mockImplementationOnce(
      () => new Promise((resolve) => (resolveLoad = resolve)),
    );
    const { unmount } = renderApp();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(['x'], 'pending.png', { type: 'image/png' })] },
    });
    unmount();

    const stale = makeLoadedImage();
    resolveLoad(stale);
    await waitFor(() => expect(stale.bitmap.close).toHaveBeenCalled());
  });

  it('keeps the newest image when image loads complete out of order', async () => {
    const resolveByName = new Map<string, (loaded: LoadedImage) => void>();
    vi.mocked(loadImageFile).mockImplementation(
      (file) => new Promise((resolve) => resolveByName.set(file.name, resolve)),
    );
    renderApp();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(['x'], 'older.png', { type: 'image/png' })] },
    });
    fireEvent.change(input, {
      target: { files: [new File(['x'], 'newer.png', { type: 'image/png' })] },
    });

    const older = makeLoadedImage(8, 4);
    const newer = makeLoadedImage(16, 8);
    resolveByName.get('newer.png')?.(newer);
    await waitFor(() => expect(screen.getByText('16 × 8')).toBeInTheDocument());
    await screen.findByTestId('dither-canvas');
    resolveByName.get('older.png')?.(older);

    await waitFor(() => expect(older.bitmap.close).toHaveBeenCalled());
    expect(screen.getByText('16 × 8')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download PNG' })).toBeEnabled();
  });

  it('loads an image dropped anywhere on the preview panel', async () => {
    renderApp();
    const panel = screen.getByRole('region', { name: 'Preview' });
    fireEvent.drop(panel, {
      dataTransfer: { files: [new File(['x'], 'dropped.png', { type: 'image/png' })] },
    });
    await screen.findByTestId('dither-canvas');
  });

  it('clears the current image back to the chooser, ready for another', async () => {
    renderApp();
    await uploadPng();
    expect(screen.getByTestId('dither-canvas')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Remove image' }));
    expect(screen.queryByTestId('dither-canvas')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Choose image' })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe('Load an image to begin.'),
    );

    await uploadPng('second.png');
    expect(screen.getByTestId('dither-canvas')).toBeInTheDocument();
  });

  it('resets image edits to the original decoded frame without clearing the image', async () => {
    const { editedBitmapToImageData } = await import('../lib/edits');
    renderApp();
    await uploadPng();
    await waitFor(() => expect(paintedWidth()).toBe(`${DEFAULT_COLS * DEFAULT_CELL}px`));
    const original = paintedWidth();

    fireEvent.click(screen.getByRole('button', { name: 'Image edits' }));
    // Invert edits the sampled pixels, so the conversion takes the edited
    // pipeline instead of the plain readback.
    const editedCalls = vi.mocked(editedBitmapToImageData).mock.calls.length;
    fireEvent.click(screen.getByRole('checkbox', { name: 'Invert colors' }));
    await waitFor(() =>
      expect(vi.mocked(editedBitmapToImageData).mock.calls.length).toBeGreaterThan(editedCalls),
    );
    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe(settledStatus(DEFAULT_COLS)),
    );

    // Reset clears every edit while keeping the decoded bitmap (distinct from
    // Remove image): the plain readback runs again and the original frame size
    // returns.
    const plainCalls = vi.mocked(bitmapToImageData).mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Reset image edits' }));
    await waitFor(() =>
      expect(vi.mocked(bitmapToImageData).mock.calls.length).toBeGreaterThan(plainCalls),
    );
    await waitFor(() => expect(paintedWidth()).toBe(original));
    expect(screen.queryByRole('button', { name: 'Choose image' })).not.toBeInTheDocument();
    expect(screen.getByTestId('dither-canvas')).toBeInTheDocument();
  });

  it('keeps intake in the preview panel, not the sidebar', () => {
    renderApp();
    const sidebar = screen.getByRole('complementary');
    expect(sidebar.querySelector('input[type="file"]')).toBeNull();
    const panel = screen.getByRole('region', { name: 'Preview' });
    expect(within(panel).getByRole('button', { name: 'Choose image' })).toBeInTheDocument();
    expect(panel.querySelector('input[type="file"]')).not.toBeNull();
  });

  it('keeps export actions in the stage, out of the header and sidebar, disabled until a frame exists', async () => {
    renderApp();
    const header = screen.getByRole('banner');
    const sidebar = screen.getByRole('complementary');
    const stage = screen.getByRole('main');
    const png = within(stage).getByRole('button', { name: 'Download PNG' });
    expect(png).toBeDisabled();
    expect(within(header).queryByRole('button', { name: 'Download PNG' })).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole('button', { name: 'Download PNG' })).not.toBeInTheDocument();
    await uploadPng();
    expect(png).toBeEnabled();
  });

  it('switches the full UI between EN and ES', async () => {
    renderApp();
    fireEvent.click(screen.getByRole('button', { name: 'Spanish' }));
    expect(await screen.findByRole('heading', { name: 'Vista previa' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Ajustes' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Inglés' }));
    expect(await screen.findByRole('heading', { name: 'Preview' })).toBeInTheDocument();
  });

  it('persists settings only across reloads', async () => {
    renderApp();
    await uploadPng();
    fireEvent.click(screen.getByRole('radio', { name: /Game Boy/ }));
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem('pixeldesign.settings.v1') ?? '{}')).toMatchObject({
        palette: 'gameboy',
      }),
    );
    const stored = JSON.parse(localStorage.getItem('pixeldesign.settings.v1') ?? '{}') as object;
    expect(Object.keys(stored).sort()).toEqual([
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

  it('reconverts on algorithm, palette and edge changes (conversionKey covers them)', async () => {
    let calls = 0;
    const requests: Array<Parameters<ConvertBackend>[0]> = [];
    const sync = createSyncBackend();
    const counting: ConvertBackend = (req) => {
      calls += 1;
      requests.push(req);
      return sync(req);
    };
    render(<App createBackend={() => ({ backend: counting, dispose: () => undefined })} />);
    await uploadPng();
    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe(settledStatus(DEFAULT_COLS)),
    );
    const settledCalls = calls;
    expect(settledCalls).toBeGreaterThan(0);

    fireEvent.change(screen.getByLabelText('Dithering algorithm'), {
      target: { value: 'atkinson' },
    });
    await waitFor(() => expect(calls).toBeGreaterThan(settledCalls));
    const afterAlgorithm = calls;
    expect(requests.at(-1)?.algorithm).toBe('atkinson');

    fireEvent.click(screen.getByRole('radio', { name: /Game Boy/ }));
    await waitFor(() => expect(calls).toBeGreaterThan(afterAlgorithm));
    const afterPalette = calls;
    expect(requests.at(-1)?.levels).toBe(4);

    fireEvent.change(screen.getByLabelText('Edges'), { target: { value: 'sobel' } });
    await waitFor(() => expect(calls).toBeGreaterThan(afterPalette));
    expect(requests.at(-1)?.edge).toBe('sobel');
  });

  it('retranslates upload rejection on locale switch', async () => {
    renderApp();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(['x'], 'notes.txt', { type: 'text/plain' })] },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(/Unsupported image format/);
    fireEvent.click(screen.getByRole('button', { name: 'Spanish' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/Formato de imagen no compatible/),
    );
    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toMatch(/Formato de imagen no compatible/),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Inglés' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/Unsupported image format/),
    );
  });

  it('closes the live bitmap on unmount (no tab-lifetime leak)', async () => {
    const { unmount } = renderApp();
    await uploadPng();
    const { loadImageFile } = await import('../lib/images');
    const mockedLoad = vi.mocked(loadImageFile);
    const lastResult = mockedLoad.mock.results[mockedLoad.mock.results.length - 1]?.value;
    const loaded = (await lastResult) as unknown as { bitmap: { close: () => void } };
    const closeSpy = vi.spyOn(loaded.bitmap, 'close');
    unmount();
    expect(closeSpy).toHaveBeenCalled();
  });

  it('repaints pixel-size changes locally and reconverts width changes', async () => {
    let calls = 0;
    const sync = createSyncBackend();
    const counting: ConvertBackend = (req) => {
      calls += 1;
      return sync(req);
    };
    render(<App createBackend={() => ({ backend: counting, dispose: () => undefined })} />);
    await uploadPng();
    const settledCalls = calls;
    expect(settledCalls).toBeGreaterThan(0);

    // Pixel size is display-only: repaint must not cost a backend round-trip.
    fireEvent.change(document.querySelector('#cell-range') as HTMLInputElement, {
      target: { value: '6' },
    });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(calls).toBe(settledCalls);
    expect(paintedWidth()).toBe(`${DEFAULT_COLS * 6}px`);

    // Width reconverts to the new raster (debounced trailing pass).
    fireEvent.change(document.querySelector('#cols-range') as HTMLInputElement, {
      target: { value: '64' },
    });
    await waitFor(() => expect(paintedWidth()).toBe(`${64 * 6}px`));
    expect(calls).toBeGreaterThan(settledCalls);
    await waitFor(() => expect(screen.getByTestId('status').textContent).toMatch(/64/));
  });

  it('coalesces a burst of rapid committed width values into one extra conversion', async () => {
    let calls = 0;
    const sync = createSyncBackend();
    const counting: ConvertBackend = (req) => {
      calls += 1;
      return sync(req);
    };
    render(<App createBackend={() => ({ backend: counting, dispose: () => undefined })} />);
    await uploadPng();
    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe(settledStatus(DEFAULT_COLS)),
    );
    const settledCalls = calls;
    expect(settledCalls).toBeGreaterThan(0);

    // Five committed values inside one window: trailing latest-wins fires a
    // single run for the newest (150).
    const slider = document.querySelector('#cols-range') as HTMLInputElement;
    for (const value of ['110', '120', '130', '140', '150']) {
      fireEvent.change(slider, { target: { value } });
    }
    await waitFor(() => expect(paintedWidth()).toBe(`${150 * DEFAULT_CELL}px`));
    expect(calls).toBe(settledCalls + 1);
    await waitFor(() => expect(screen.getByTestId('status').textContent).toMatch(/150/));
  });

  it('stages numeric keystrokes as drafts and converts once on commit', async () => {
    let calls = 0;
    const sync = createSyncBackend();
    const counting: ConvertBackend = (req) => {
      calls += 1;
      return sync(req);
    };
    render(<App createBackend={() => ({ backend: counting, dispose: () => undefined })} />);
    await uploadPng();
    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe(settledStatus(DEFAULT_COLS)),
    );
    const settledCalls = calls;

    const numeric = screen.getByRole('spinbutton', { name: 'Exact width' });
    fireEvent.change(numeric, { target: { value: '1' } });
    fireEvent.change(numeric, { target: { value: '12' } });
    fireEvent.change(numeric, { target: { value: '120' } });
    await new Promise((resolve) => setTimeout(resolve, CONVERSION_DEBOUNCE_MS + 150));
    expect(calls).toBe(settledCalls);

    fireEvent.keyDown(numeric, { key: 'Enter' });
    await waitFor(() => expect(paintedWidth()).toBe(`${120 * DEFAULT_CELL}px`));
    expect(calls).toBe(settledCalls + 1);
  });

  it('announces only the settled status during rapid reconverts', async () => {
    renderApp();
    await uploadPng();
    await waitFor(() => expect(screen.getByTestId('status').textContent).toMatch(/pixels/));
    const statusEl = screen.getByTestId('status');
    const settled = statusEl.textContent;
    const { history, stop } = trackLiveRegionText();

    fireEvent.change(document.querySelector('#cols-range') as HTMLInputElement, {
      target: { value: '64' },
    });
    expect(statusEl.textContent).toBe(settled);

    await waitFor(() => expect(statusEl.textContent).toBe(settledStatus(64)));
    stop();
    expect(history.some((value) => value.includes('Dithering'))).toBe(false);
  });

  it('keeps the canvas and goes straight to the convert phase on a reconversion', async () => {
    const { pending, complete } = await renderWithDeferredBackend();

    const statusbar = document.querySelector('.statusbar-status') as HTMLElement;
    const { history, stop } = trackTextChanges(statusbar);
    fireEvent.change(document.querySelector('#cols-range') as HTMLInputElement, {
      target: { value: '64' },
    });
    await waitFor(() => expect(pending).toHaveLength(2));
    stop();

    // A reconversion already has a canvas on screen, so it must not spend a
    // paint yield re-showing the skeleton. The status lands on the new target
    // right away and the canvas is never swapped out.
    expect(statusbar.textContent).toMatch(/^Dithering…: 64×\d+$/);
    expect(history.every((value) => !value.includes('%'))).toBe(true);
    expect(screen.getByTestId('preview-pending')).toHaveTextContent(/Dithering…/);
    expect(screen.getByTestId('dither-canvas')).toBeInTheDocument();
    expect(screen.queryByTestId('preview-skeleton')).not.toBeInTheDocument();

    complete(1, 1);
    await waitFor(() => expect(screen.queryByTestId('preview-pending')).not.toBeInTheDocument());
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(statusbar.textContent).toMatch(/^Preview updated: 64 × \d+ pixels\.$/);
  });

  it('shows the decode skeleton while the image load is pending, then the conversion phase', async () => {
    let resolveLoad!: (loaded: LoadedImage) => void;
    vi.mocked(loadImageFile).mockImplementationOnce(
      () => new Promise((resolve) => (resolveLoad = resolve)),
    );
    const driver = makeDeferredBackend();
    render(<App createBackend={() => ({ backend: driver.backend, dispose: vi.fn() })} />);
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [new File(['x'], 'white.png', { type: 'image/png' })] },
    });

    const skeleton = await screen.findByTestId('preview-skeleton');
    expect(skeleton).toHaveAttribute('role', 'status');
    expect(skeleton).toHaveAttribute('aria-busy', 'true');
    expect(skeleton).toHaveTextContent('Loading image…');
    expect(screen.queryByTestId('dither-canvas')).not.toBeInTheDocument();

    await act(async () => {
      resolveLoad(makeLoadedImage());
    });
    await waitFor(() => expect(driver.pending).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByTestId('preview-skeleton')).toHaveTextContent('Dithering…'),
    );
    expect(screen.queryByTestId('dither-canvas')).not.toBeInTheDocument();

    driver.complete(0, 1);
    await screen.findByTestId('dither-canvas');
    expect(screen.queryByTestId('preview-skeleton')).not.toBeInTheDocument();
  });

  it('streams worker progress into the pending bar and clears it on settle', async () => {
    const pending: Array<{
      req: Parameters<ConvertBackend>[0];
      resolve: (response: ConvertResponse) => void;
    }> = [];
    const sync = createSyncBackend();
    let initial = true;
    const backend: ConvertBackend = (req, onProgress) => {
      if (initial) {
        initial = false;
        return sync(req, onProgress);
      }
      onProgress?.({ phase: 'quantize', done: 3, total: 4 });
      return new Promise((resolve) => pending.push({ req, resolve }));
    };

    render(<App createBackend={() => ({ backend, dispose: vi.fn() })} />);
    await uploadPng();
    fireEvent.change(document.querySelector('#cols-range') as HTMLInputElement, {
      target: { value: '64' },
    });

    await waitFor(() =>
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '75'),
    );
    expect(screen.getByTestId('preview-pending')).toHaveTextContent('75%');
    expect(document.querySelector('.statusbar-status')?.textContent).toMatch(/Dithering…: 64×/);

    const request = pending[0];
    if (!request) throw new Error('Missing conversion');
    request.resolve({
      id: request.req.id,
      width: request.req.width,
      height: request.req.height,
      levels: 2,
      indices: new Uint8Array(request.req.width * request.req.height).fill(1),
      palette: Uint8Array.from([10, 10, 10, 242, 240, 235]),
    });
    await waitFor(() => expect(screen.queryByRole('progressbar')).not.toBeInTheDocument());
    expect(screen.queryByTestId('preview-pending')).not.toBeInTheDocument();
    expect(document.querySelector('.statusbar-status')?.textContent).toMatch(
      /Preview updated: 64 ×/,
    );
  });

  it('never dispatches a first run superseded inside its paint yield', async () => {
    const driver = makeDeferredBackend();
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    let restored = false;
    try {
      render(<App createBackend={() => ({ backend: driver.backend, dispose: vi.fn() })} />);
      const statusbar = document.querySelector('.statusbar-status') as HTMLElement;
      fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
        target: { files: [new File(['x'], 'white.png', { type: 'image/png' })] },
      });
      await waitFor(() => expect(statusbar.textContent).toMatch(/Applying adjustments/));
      expect(screen.getByTestId('preview-progress')).toBeInTheDocument();

      fireEvent.change(document.querySelector('#cols-range') as HTMLInputElement, {
        target: { value: '80' },
      });
      expect(statusbar.textContent).toMatch(/Dithering…: white\.png/);

      act(() => {
        for (const cb of rafQueue.splice(0)) cb(performance.now());
      });
      act(() => {
        for (const cb of rafQueue.splice(0)) cb(performance.now());
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(driver.pending).toHaveLength(0);
      expect(statusbar.textContent).toMatch(/Dithering…: white\.png/);
      expect(statusbar.textContent).not.toMatch(/Applying adjustments/);

      rafSpy.mockRestore();
      restored = true;
      await waitFor(() => expect(driver.pending).toHaveLength(1));
      expect(driver.pending[0]?.req.width).toBe(80);
      driver.complete(0, 1);
      await waitFor(() => expect(paintedWidth()).toBe(`${80 * DEFAULT_CELL}px`));
      await waitFor(() => expect(screen.queryByTestId('preview-pending')).not.toBeInTheDocument());
    } finally {
      if (!restored) rafSpy.mockRestore();
    }
  });

  it('keeps a live backend across the StrictMode remount', async () => {
    const entries: Array<{ dead: boolean }> = [];
    const sync = createSyncBackend();
    const createBackend = (): BackendHandle => {
      const entry = { dead: false };
      entries.push(entry);
      return {
        backend: (request, onProgress) =>
          entry.dead ? new Promise<ConvertResponse>(() => undefined) : sync(request, onProgress),
        dispose: () => {
          entry.dead = true;
        },
      };
    };

    render(
      <StrictMode>
        <App createBackend={createBackend} />
      </StrictMode>,
    );
    await waitFor(() => expect(entries).toHaveLength(2));
    expect(entries[0]?.dead).toBe(true);
    expect(entries[1]?.dead).toBe(false);

    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [new File(['x'], 'white.png', { type: 'image/png' })] },
    });
    expect(await screen.findByTestId('dither-canvas')).toBeInTheDocument();
    expect(entries[1]?.dead).toBe(false);
  });

  it('clears the pending layer when the image is removed mid-conversion', async () => {
    await renderWithDeferredBackend();

    fireEvent.change(document.querySelector('#cols-range') as HTMLInputElement, {
      target: { value: '64' },
    });
    await waitFor(() => expect(screen.getByTestId('preview-pending')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Remove image' }));
    expect(screen.queryByTestId('preview-pending')).not.toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.queryByTestId('dither-canvas')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Choose image' })).toBeInTheDocument();
    await waitFor(() =>
      expect(document.querySelector('.statusbar-status')?.textContent).toBe(
        'Load an image to begin.',
      ),
    );
  });

  describe('options dock toggle', () => {
    it('hides and shows the dock and announces the state', () => {
      renderApp();
      const toggle = screen.getByRole('button', { name: 'Hide options' });
      const sidebar = document.getElementById('options-sidebar');
      expect(sidebar).not.toBeNull();
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(toggle).toHaveAttribute('aria-controls', 'options-sidebar');
      expect(toggle).toHaveAttribute('title', 'Hide options');
      expect(sidebar).not.toHaveAttribute('hidden');
      expect(screen.getByRole('complementary')).toBeInTheDocument();

      fireEvent.click(toggle);
      expect(sidebar).toHaveAttribute('hidden');
      expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(toggle).toHaveAttribute('aria-label', 'Show options');
      expect(toggle).toHaveAccessibleName('Show options');

      fireEvent.click(toggle);
      expect(sidebar).not.toHaveAttribute('hidden');
      expect(screen.getByRole('complementary')).toBeInTheDocument();
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(toggle).toHaveAccessibleName('Hide options');
    });

    it('keeps Collapsible state across a hide/show cycle', () => {
      renderApp();
      fireEvent.click(screen.getByRole('button', { name: 'Image edits' }));
      expect(screen.getByRole('button', { name: 'Reset image edits' })).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Hide options' }));
      fireEvent.click(screen.getByRole('button', { name: 'Show options' }));
      expect(screen.getByRole('button', { name: 'Reset image edits' })).toBeInTheDocument();
    });

    it('keeps EN/ES parity for the toggle strings', async () => {
      for (const key of ['editor:sidebar.hide', 'editor:sidebar.show'] as const) {
        expect(i18n.getFixedT('en')(key).length).toBeGreaterThan(0);
        expect(i18n.getFixedT('es')(key).length).toBeGreaterThan(0);
        expect(i18n.getFixedT('en')(key)).not.toBe(i18n.getFixedT('es')(key));
      }
      renderApp();
      fireEvent.click(screen.getByRole('button', { name: 'Spanish' }));
      const hide = await screen.findByRole('button', { name: 'Ocultar opciones' });
      expect(hide).toHaveAttribute('title', 'Ocultar opciones');
      fireEvent.click(hide);
      expect(await screen.findByRole('button', { name: 'Mostrar opciones' })).toHaveAttribute(
        'aria-expanded',
        'false',
      );
      await i18n.changeLanguage('en');
    });
  });

  describe('viewport auto-fit', () => {
    it('fits width to the stage on upload', async () => {
      try {
        stubResizeObserver();
        renderApp();
        setViewportWidth(() => 740);
        await uploadPng();
        const expectedCols = fitCols(740, DEFAULT_CELL);
        expect(expectedCols).not.toBeNull();
        await waitFor(() =>
          expect(screen.getByTestId('status').textContent).toBe(settledStatus(expectedCols!)),
        );
        // 740px stage − 24px stage chrome at 1px per dot → 716 dots at 1:1.
        expect(expectedCols).toBe(716);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('refits width on viewport resize while auto-fit is armed', async () => {
      try {
        const ro = stubResizeObserver();
        renderApp();
        let width = 740;
        setViewportWidth(() => width);
        await uploadPng();
        await waitFor(() =>
          expect(screen.getByTestId('status').textContent).toBe(settledStatus(716)),
        );

        width = 400;
        ro.fire();
        await new Promise((resolve) => setTimeout(resolve, FIT_DEBOUNCE_MS + 50));
        const expectedCols = fitCols(400, DEFAULT_CELL);
        // 400px stage − 24px stage chrome → 376 dots.
        expect(expectedCols).toBe(376);
        await waitFor(() =>
          expect(screen.getByTestId('status').textContent).toBe(settledStatus(expectedCols!)),
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('respects manual width across resizes and re-arms on the next upload', async () => {
      try {
        const ro = stubResizeObserver();
        renderApp();
        let width = 740;
        setViewportWidth(() => width);
        await uploadPng();
        await waitFor(() =>
          expect(screen.getByTestId('status').textContent).toBe(settledStatus(716)),
        );

        fireEvent.change(document.querySelector('#cols-range') as HTMLInputElement, {
          target: { value: '64' },
        });
        await waitFor(() =>
          expect(screen.getByTestId('status').textContent).toBe(settledStatus(64)),
        );

        width = 400;
        ro.fire();
        await new Promise((resolve) => setTimeout(resolve, FIT_DEBOUNCE_MS + 100));
        expect(screen.getByTestId('status').textContent).toBe(settledStatus(64));

        await uploadPng('white-2.png');
        await waitFor(() =>
          expect(screen.getByTestId('status').textContent).toBe(settledStatus(376)),
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('raises the pixel size to fill a stage wider than the dot ceiling', async () => {
      try {
        stubResizeObserver();
        renderApp();
        // Usable 19976 at 1 px per dot → the width fit saturates at 4096 dots
        // and the zoom floors to 4, so the canvas fills the stage at 4096 × 4.
        const width = 20000;
        setViewportWidth(() => width);
        await uploadPng();
        expect(fitZoom(width, DEFAULT_CELL, MIN_COLS)).toEqual({ cols: MAX_COLS, cell: 4 });
        await waitFor(() =>
          expect(screen.getByTestId('status').textContent).toBe(settledStatus(MAX_COLS)),
        );
        expect(document.querySelector('#cell-range')).toHaveAttribute(
          'aria-valuetext',
          '4 px per pixel',
        );
        await waitFor(() => expect(paintedWidth()).toBe(`${MAX_COLS * 4}px`));
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('respects a manual pixel size across resizes while width keeps fitting', async () => {
      try {
        const ro = stubResizeObserver();
        renderApp();
        let width = 6024;
        setViewportWidth(() => width);
        await uploadPng();
        await waitFor(() =>
          expect(screen.getByTestId('status').textContent).toBe(settledStatus(MAX_COLS)),
        );

        fireEvent.change(document.querySelector('#cell-range') as HTMLInputElement, {
          target: { value: '6' },
        });
        expect(document.querySelector('#cell-range')).toHaveAttribute(
          'aria-valuetext',
          '6 px per pixel',
        );

        // Resize narrower: width follows the fit at the manual pixel size
        // ((1200 − 24) / 6 = 196), the zoom must not move.
        width = 1200;
        ro.fire();
        await new Promise((resolve) => setTimeout(resolve, FIT_DEBOUNCE_MS + 50));
        await waitFor(() =>
          expect(screen.getByTestId('status').textContent).toBe(settledStatus(196)),
        );
        expect(document.querySelector('#cell-range')).toHaveAttribute(
          'aria-valuetext',
          '6 px per pixel',
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('re-arms the zoom on the next image load', async () => {
      try {
        const ro = stubResizeObserver();
        renderApp();
        let width = 12000;
        setViewportWidth(() => width);
        await uploadPng();
        await waitFor(() =>
          expect(screen.getByTestId('status').textContent).toBe(settledStatus(MAX_COLS)),
        );
        expect(document.querySelector('#cell-range')).toHaveAttribute(
          'aria-valuetext',
          '2 px per pixel',
        );

        // Manual cell sticks across the resize the fit would zoom into.
        fireEvent.change(document.querySelector('#cell-range') as HTMLInputElement, {
          target: { value: '1' },
        });
        width = 14000;
        ro.fire();
        await new Promise((resolve) => setTimeout(resolve, FIT_DEBOUNCE_MS + 50));
        expect(document.querySelector('#cell-range')).toHaveAttribute(
          'aria-valuetext',
          '1 px per pixel',
        );

        // The next image re-arms both flags: zoom floor 13976 / 4096 = 3.
        await uploadPng('white-2.png');
        await waitFor(() =>
          expect(document.querySelector('#cell-range')).toHaveAttribute(
            'aria-valuetext',
            '3 px per pixel',
          ),
        );
        expect(screen.getByTestId('status').textContent).toBe(settledStatus(MAX_COLS));
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });
});
