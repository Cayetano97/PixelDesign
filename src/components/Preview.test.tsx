import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Preview, { prefersReducedMotion } from './Preview';
import type { ConvertFrame } from '../lib/dither';
import { CONVERSION_DEBOUNCE_MS } from '../lib/timing';
import '../i18n';

const FRAME: ConvertFrame = {
  width: 4,
  height: 2,
  levels: 2,
  indices: Uint8Array.from([0, 1, 0, 1, 1, 0, 1, 0]),
};

interface Recorded {
  drawImage: ReturnType<typeof vi.fn>;
  putImageData: ReturnType<typeof vi.fn>;
  smoothing: boolean[];
  created: Array<{ width: number; height: number }>;
}

// jsdom has no canvas implementation: this recorder stands in for the 2d
// context so the paint path's decisions (device scale, smoothing, raster size)
// are observable.
function installContext(): Recorded {
  const recorded: Recorded = {
    drawImage: vi.fn(),
    putImageData: vi.fn(),
    smoothing: [],
    created: [],
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    recorded.created.push({ width: this.width, height: this.height });
    const ctx = {
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
        colorSpace: 'srgb',
      }),
      putImageData: recorded.putImageData,
      drawImage: recorded.drawImage,
      clearRect: vi.fn(),
      canvas: this,
      set imageSmoothingEnabled(value: boolean) {
        recorded.smoothing.push(value);
      },
      get imageSmoothingEnabled() {
        return recorded.smoothing[recorded.smoothing.length - 1] ?? true;
      },
    };
    return ctx as unknown as CanvasRenderingContext2D;
  });
  return recorded;
}

function renderPreview(overrides: Partial<Parameters<typeof Preview>[0]> = {}) {
  return render(
    <Preview frame={FRAME} cell={8} palette="mono" algorithm="floyd" hasImage {...overrides} />,
  );
}

function canvas(): HTMLCanvasElement {
  return screen.getByTestId('dither-canvas') as HTMLCanvasElement;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function flush() {
  act(() => {
    vi.advanceTimersByTime(CONVERSION_DEBOUNCE_MS + 32);
  });
}

describe('Preview paint', () => {
  it('paints the frame raster into the canvas with pixel-exact scaling', () => {
    const recorded = installContext();
    renderPreview();
    flush();
    expect(recorded.drawImage).toHaveBeenCalledTimes(1);
    // devicePixelRatio 1 × cell 8 -> 8 device pixels per output pixel.
    expect(canvas().width).toBe(FRAME.width * 8);
    expect(canvas().height).toBe(FRAME.height * 8);
    expect(canvas().style.width).toBe(`${FRAME.width * 8}px`);
    // Nearest-neighbour scaling keeps dithered pixels crisp.
    expect(recorded.smoothing.at(-1)).toBe(false);
  });

  it('repaints immediately when the pixel size changes', () => {
    const recorded = installContext();
    const { rerender } = renderPreview();
    flush();
    const paints = recorded.drawImage.mock.calls.length;
    rerender(<Preview frame={FRAME} cell={4} palette="mono" algorithm="floyd" hasImage />);
    act(() => {
      vi.advanceTimersByTime(16);
    });
    expect(recorded.drawImage.mock.calls.length).toBeGreaterThan(paints);
    expect(canvas().width).toBe(FRAME.width * 4);
  });

  it('does not repaint the canvas on progress updates (pending layer only)', () => {
    const recorded = installContext();
    const { rerender } = renderPreview();
    flush();
    const paints = recorded.drawImage.mock.calls.length;
    rerender(
      <Preview
        frame={FRAME}
        cell={8}
        palette="mono"
        algorithm="floyd"
        hasImage
        isReconverting
        convertPhase="convert"
        convertProgress={{ done: 1, total: 4 }}
      />,
    );
    flush();
    expect(recorded.drawImage.mock.calls.length).toBe(paints);
  });

  it('bounds the backing raster inside the 16 MP budget without cropping', () => {
    installContext();
    const wide: ConvertFrame = {
      width: 200,
      height: 2500,
      levels: 2,
      indices: new Uint8Array(200 * 2500),
    };
    renderPreview({ frame: wide, cell: 16 });
    flush();
    expect(canvas().width * canvas().height).toBeLessThanOrEqual(16_000_000);
    expect(canvas().width / canvas().height).toBeCloseTo(200 / 2500, 2);
  });

  it('paints instantly under prefers-reduced-motion', () => {
    const recorded = installContext();
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: true,
        media: '',
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      })),
    );
    expect(prefersReducedMotion()).toBe(true);
    renderPreview();
    expect(recorded.drawImage).toHaveBeenCalledTimes(1);
  });
});

describe('Preview states', () => {
  it('shows the intake surface without a frame', () => {
    installContext();
    renderPreview({ frame: null, hasImage: false });
    expect(screen.getByRole('button', { name: 'Choose image' })).toBeInTheDocument();
    expect(screen.getByText(/never uploaded/i)).toBeInTheDocument();
  });

  it('shows a visible alert when conversion fails', () => {
    installContext();
    renderPreview({ frame: null, hasImage: false, error: 'Conversion failed.' });
    expect(screen.getByRole('alert')).toHaveTextContent('Conversion failed.');
    // Intake stays reachable so a broken image can be replaced.
    expect(screen.getByRole('button', { name: 'Choose image' })).toBeInTheDocument();
  });

  it('keeps the frame visible while surfacing an error', () => {
    installContext();
    renderPreview({ error: 'Conversion failed.' });
    expect(screen.getByRole('alert')).toHaveTextContent('Conversion failed.');
    expect(canvas()).toBeInTheDocument();
  });

  it('shows a dithered skeleton while converting without a frame', () => {
    installContext();
    const { container } = renderPreview({ frame: null, isConverting: true });
    expect(screen.getByTestId('preview-skeleton')).toHaveAttribute('role', 'status');
    expect(screen.getByTestId('preview-skeleton')).toHaveAttribute('aria-busy', 'true');
    expect(container.querySelector('.dither-skel')).not.toBeNull();
  });

  it('prefers the frame over the converting skeleton', () => {
    installContext();
    renderPreview({ isConverting: true });
    expect(screen.queryByTestId('preview-skeleton')).not.toBeInTheDocument();
    expect(canvas()).toBeInTheDocument();
  });

  it('prefers the error over the converting skeleton', () => {
    installContext();
    renderPreview({ frame: null, isConverting: true, error: 'Conversion failed.' });
    expect(screen.queryByTestId('preview-skeleton')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('keeps the canvas mounted and unobstructed while reconverting', () => {
    installContext();
    renderPreview({ isReconverting: true });
    expect(canvas()).toBeInTheDocument();
    expect(screen.queryByTestId('preview-skeleton')).not.toBeInTheDocument();
  });

  it('keeps only the initial busy indication until a frame exists', () => {
    installContext();
    renderPreview({ frame: null, hasImage: true, isConverting: true });
    expect(screen.getByTestId('preview-progress')).toBeInTheDocument();
    expect(screen.getByTestId('preview-skeleton')).toBeInTheDocument();
  });
});

describe('Preview pending layer', () => {
  it('labels the pending pill per phase and appends percent only when determinate', () => {
    installContext();
    const { rerender } = renderPreview({
      isReconverting: true,
      convertPhase: 'prepare',
    });
    expect(screen.getByTestId('preview-pending')).toHaveTextContent('Applying adjustments…');

    rerender(
      <Preview
        frame={FRAME}
        cell={8}
        palette="mono"
        algorithm="floyd"
        hasImage
        isReconverting
        convertPhase="convert"
        convertProgress={{ done: 2, total: 8 }}
      />,
    );
    expect(screen.getByTestId('preview-pending')).toHaveTextContent('Dithering… · 25%');
  });

  it('exposes determinate aria values only with progress', () => {
    installContext();
    const { rerender } = renderPreview({ isReconverting: true });
    const bar = screen.getByTestId('preview-progress');
    expect(bar).not.toHaveAttribute('aria-valuenow');
    expect(bar.className).toContain('is-indeterminate');

    rerender(
      <Preview
        frame={FRAME}
        cell={8}
        palette="mono"
        algorithm="floyd"
        hasImage
        isReconverting
        convertPhase="convert"
        convertProgress={{ done: 1, total: 4 }}
      />,
    );
    expect(screen.getByTestId('preview-progress')).toHaveAttribute('aria-valuenow', '25');
    expect(screen.getByTestId('preview-progress').className).toContain('is-determinate');
  });

  it('shows a phase-aware skeleton label with percent', () => {
    installContext();
    const { rerender } = renderPreview({ frame: null, isLoadingImage: true });
    expect(screen.getByTestId('preview-skeleton')).toHaveAttribute('aria-label', 'Loading image…');
    rerender(
      <Preview
        frame={null}
        cell={8}
        palette="mono"
        algorithm="floyd"
        hasImage
        isConverting
        convertPhase="convert"
        convertProgress={{ done: 3, total: 4 }}
      />,
    );
    const skeleton = screen.getByTestId('preview-skeleton');
    expect(skeleton).toHaveAttribute('aria-label', 'Dithering…');
    expect(skeleton).toHaveTextContent('75%');
  });

  it('describes the canvas for assistive tech instead of a text dump', () => {
    installContext();
    renderPreview({ algorithm: 'atkinson' });
    expect(canvas()).toHaveAttribute('aria-label', 'Dithered preview: 4 × 2 pixels, Atkinson');
    // The ASCII-era hidden <pre> is gone: a raster has no text alternative.
    expect(document.querySelector('pre')).toBeNull();
  });

  it('keeps EN/ES parity for the pending-layer strings', async () => {
    const { default: i18n } = await import('../i18n');
    const en = i18n.getResourceBundle('en', 'editor') as Record<string, unknown>;
    const es = i18n.getResourceBundle('es', 'editor') as Record<string, unknown>;
    const keysOf = (value: unknown, prefix = ''): string[] => {
      if (typeof value !== 'object' || value === null) return [prefix];
      return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
        keysOf(child, prefix ? `${prefix}.${key}` : key),
      );
    };
    expect(keysOf(es).sort()).toEqual(keysOf(en).sort());
  });
});

describe('Preview image intake', () => {
  it('opens the picker from the chooser', () => {
    installContext();
    renderPreview({ frame: null, hasImage: false });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const click = vi.spyOn(input, 'click').mockImplementation(() => undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Choose image' }));
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('reports a file dropped anywhere on the panel', () => {
    installContext();
    const onFile = vi.fn();
    const { container } = renderPreview({ frame: null, hasImage: false, onFile });
    const panel = container.querySelector('section.preview-panel') as HTMLElement;
    const file = new File(['x'], 'a.png', { type: 'image/png' });
    fireEvent.drop(panel, { dataTransfer: { files: [file] } });
    expect(onFile).toHaveBeenCalledWith(file);
  });

  it('keeps the drop highlight stable while the cursor crosses child nodes', () => {
    installContext();
    const { container } = renderPreview();
    const panel = container.querySelector('section.preview-panel') as HTMLElement;
    fireEvent.dragEnter(panel);
    fireEvent.dragEnter(panel);
    expect(panel).toHaveAttribute('data-drop-active', 'true');
    fireEvent.dragLeave(panel);
    expect(panel).toHaveAttribute('data-drop-active', 'true');
    fireEvent.dragLeave(panel);
    expect(panel).toHaveAttribute('data-drop-active', 'false');
  });

  it('shows the remove action only while an image is loaded', () => {
    installContext();
    const onClear = vi.fn();
    const { rerender } = renderPreview({ onClear });
    fireEvent.click(screen.getByRole('button', { name: 'Remove image' }));
    expect(onClear).toHaveBeenCalledTimes(1);
    rerender(<Preview frame={null} cell={8} palette="mono" algorithm="floyd" onClear={onClear} />);
    expect(screen.queryByRole('button', { name: 'Remove image' })).not.toBeInTheDocument();
  });

  it('reports a pasted image via clipboardData', () => {
    installContext();
    const onFile = vi.fn();
    const { container } = renderPreview({ frame: null, hasImage: false, onFile });
    const panel = container.querySelector('section.preview-panel') as HTMLElement;
    const file = new File(['x'], 'p.png', { type: 'image/png' });
    fireEvent.paste(panel, { clipboardData: { files: [file] } });
    expect(onFile).toHaveBeenCalledWith(file);
  });

  it('reports a pasted image from clipboard items when files is empty', () => {
    installContext();
    const onFile = vi.fn();
    const { container } = renderPreview({ frame: null, hasImage: false, onFile });
    const panel = container.querySelector('section.preview-panel') as HTMLElement;
    const file = new File(['x'], 'p.png', { type: 'image/png' });
    fireEvent.paste(panel, {
      clipboardData: {
        files: [],
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
      },
    });
    expect(onFile).toHaveBeenCalledWith(file);
  });

  it('ignores non-image clipboard content', () => {
    installContext();
    const onFile = vi.fn();
    const { container } = renderPreview({ frame: null, hasImage: false, onFile });
    const panel = container.querySelector('section.preview-panel') as HTMLElement;
    fireEvent.paste(panel, {
      clipboardData: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
      },
    });
    expect(onFile).not.toHaveBeenCalled();
  });
});
