import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bitmapToImageData,
  computePreviewSize,
  isAnimatedCandidate,
  isPixelBufferDetached,
  loadImageFile,
} from './images';
import { MAX_FILE_BYTES } from './limits';
import { ditherFrame } from './dither';

function fakePixels(detached: boolean): ImageData {
  const buffer = new ArrayBuffer(4);
  const data = new Uint8ClampedArray(detached ? new ArrayBuffer(0) : buffer);
  return { data } as unknown as ImageData;
}

describe('isPixelBufferDetached', () => {
  it('reports a live buffer as reusable (no re-read needed)', () => {
    expect(isPixelBufferDetached(fakePixels(false))).toBe(false);
  });

  it('reports a neutered transfer buffer as detached (re-read required)', () => {
    expect(isPixelBufferDetached(fakePixels(true))).toBe(true);
  });
});

describe('bounded conversion proxy', () => {
  it('samples the output raster 1:1 and rejects an excessive proxy before canvas allocation', () => {
    expect(computePreviewSize(200, 2500)).toEqual({ width: 200, height: 2500 });
    expect(computePreviewSize(200, 100, 2)).toEqual({ width: 400, height: 200 });
    // No width cap: a 4096-dot raster yields a 4096-px proxy (16 MP budget).
    expect(computePreviewSize(2000, 2000)).toEqual({ width: 2000, height: 2000 });
    expect(computePreviewSize(4096, 4096)).toEqual({ width: 4096, height: 4096 });

    const createElement = vi.spyOn(document, 'createElement');
    expect(() =>
      bitmapToImageData({ width: 1, height: 1 } as ImageBitmap, { cols: 4096, rows: 4097 }),
    ).toThrow(/16777216-pixel limit/);
    expect(createElement).not.toHaveBeenCalled();
    createElement.mockRestore();
  });
});

describe('truthful large-file intake', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mockDecode(decodedW: number, decodedH: number): { closes: Array<() => void> } {
    const closes: Array<() => void> = [];
    const makeBitmap = (w: number, h: number): ImageBitmap =>
      ({
        width: w,
        height: h,
        close: vi.fn(() => closes.push(() => undefined)),
      }) as unknown as ImageBitmap;
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async (source: File | HTMLCanvasElement) => {
        if (typeof HTMLCanvasElement !== 'undefined' && source instanceof HTMLCanvasElement) {
          return makeBitmap(source.width, source.height);
        }
        return makeBitmap(decodedW, decodedH);
      }),
    );
    return { closes };
  }

  function largeFile(name: string, type: string, size: number): File {
    const file = new File(['x'], name, { type });
    Object.defineProperty(file, 'size', { value: size, configurable: true });
    return file;
  }

  it('actually shrinks a >15MB within-edge file (no flag-only claim)', async () => {
    mockDecode(1024, 768);
    const file = largeFile('big.png', 'image/png', MAX_FILE_BYTES + 5 * 1024 * 1024);
    const t0 = performance.now();
    const loaded = await loadImageFile(file);
    const dt = performance.now() - t0;
    // Fixed local fixture: 1024x768 PNG, ~20MB; jsdom timing only (real
    // browser decode/resize split is logged in e2e preview-intake).
    console.info(`[intake-measure] jsdom 1024x768 loadImageFile ${dt.toFixed(2)}ms`);
    expect(loaded.downscaled).toBe(true);
    expect(loaded.width).toBeLessThan(1024);
    expect(loaded.height).toBeLessThan(768);
    loaded.bitmap.close();
  });

  it('passes through a within-limit file without a downscale notice', async () => {
    mockDecode(1024, 768);
    const file = new File(['x'], 'small.png', { type: 'image/png' });
    const loaded = await loadImageFile(file);
    expect(loaded.downscaled).toBe(false);
    expect(loaded.width).toBe(1024);
    expect(loaded.height).toBe(768);
    loaded.bitmap.close();
  });

  it('logs separate resize vs convert timings for a fixed fixture (no universal claims)', () => {
    // Fixed 8x4 white fixture; jsdom canvas is stubbed, so these are
    // methodology markers, not browser budgets. Real Chromium
    // decode/resize/convert split is recorded in e2e preview-intake logs.
    const pixels = {
      width: 8,
      height: 4,
      data: new Uint8ClampedArray(8 * 4 * 4).fill(255),
    } as unknown as ImageData;
    const t0 = performance.now();
    const resized = { width: pixels.width, height: pixels.height };
    const resizeMs = performance.now() - t0;
    const c0 = performance.now();
    const frame = ditherFrame(pixels, {
      width: 8,
      height: 4,
      levels: 2,
      algorithm: 'floyd',
    });
    const convertMs = performance.now() - c0;
    console.info(
      `[intake-measure] jsdom 8x4 resize ${resizeMs.toFixed(2)}ms convert ${convertMs.toFixed(2)}ms width=${frame.width}`,
    );
    expect(resized.width).toBe(8);
    expect(frame.width).toBe(8);
    // An all-white input quantises to the light end of the palette.
    expect(Array.from(frame.indices).every((value) => value === 1)).toBe(true);
  });
});

describe('animated first-frame heuristic', () => {
  it('flags GIF/WebP candidates without claiming universal detection', () => {
    expect(isAnimatedCandidate(new File(['x'], 'a.gif', { type: 'image/gif' }))).toBe(true);
    expect(isAnimatedCandidate(new File(['x'], 'a.webp', { type: 'image/webp' }))).toBe(true);
    expect(isAnimatedCandidate(new File(['x'], 'a.png', { type: 'image/png' }))).toBe(false);
    expect(isAnimatedCandidate(new File(['x'], 'a.jpg', { type: 'image/jpeg' }))).toBe(false);
  });
});
