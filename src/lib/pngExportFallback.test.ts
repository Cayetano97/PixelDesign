import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadDitherPng } from './pngExport';
import type { ConvertFrame } from './dither';

// Simulates the level-9 chunk failing to load (network split-load failure):
// every dynamic import() of it rejects, so the export must fall through to
// the CompressionStream default and then canvas.toBlob.
vi.mock('./pngDeflateLevel9', () => {
  throw new Error('level-9 chunk unavailable');
});

const FRAME: ConvertFrame = {
  width: 2,
  height: 2,
  levels: 2,
  indices: Uint8Array.from([0, 1, 1, 0]),
};

function captureObjectUrls(): Blob[] {
  const blobs: Blob[] = [];
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn((blob: Blob) => {
      blobs.push(blob);
      return 'blob:test';
    }),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
  return blobs;
}

function clearObjectUrls(): void {
  Reflect.deleteProperty(URL, 'createObjectURL');
  Reflect.deleteProperty(URL, 'revokeObjectURL');
}

function stubToBlob(
  impl: (callback: BlobCallback) => void = (callback) =>
    callback(new Blob(['x'], { type: 'image/png' })),
): {
  spy: ReturnType<typeof vi.fn>;
  restore: () => void;
} {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'toBlob');
  const spy = vi.fn(impl);
  Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
    configurable: true,
    writable: true,
    value: spy,
  });
  return {
    spy,
    restore: () => {
      if (descriptor) Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', descriptor);
      else Reflect.deleteProperty(HTMLCanvasElement.prototype, 'toBlob');
    },
  };
}

function blobBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('blob read failed'));
    reader.readAsArrayBuffer(blob);
  });
}

describe('downloadDitherPng without the level-9 chunk', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearObjectUrls();
  });

  beforeEach(() => {
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  });

  it('falls back to canvas.toBlob when no CompressionStream exists either', async () => {
    const blobs = captureObjectUrls();
    const toBlob = stubToBlob((callback) => callback(new Blob(['x'], { type: 'image/png' })));
    vi.stubGlobal('CompressionStream', undefined);
    try {
      await downloadDitherPng('dither.png', FRAME, 'mono');
      expect(toBlob.spy).toHaveBeenCalledTimes(1);
      expect(blobs).toHaveLength(1);
    } finally {
      toBlob.restore();
    }
  });

  it('uses the CompressionStream default when the stream exists', async () => {
    const blobs = captureObjectUrls();
    const toBlob = stubToBlob((callback) => callback(new Blob(['x'], { type: 'image/png' })));
    try {
      await downloadDitherPng('dither.png', FRAME, 'mono');
      expect(toBlob.spy).not.toHaveBeenCalled();
      expect(blobs).toHaveLength(1);
      const bytes = await blobBytes(blobs[0] as Blob);
      expect(Array.from(bytes.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    } finally {
      toBlob.restore();
    }
  });

  it('skips the download when the frame is no longer current', async () => {
    const blobs = captureObjectUrls();
    try {
      await downloadDitherPng('dither.png', FRAME, 'mono', () => false);
      expect(blobs).toHaveLength(0);
    } finally {
      clearObjectUrls();
    }
  });
});
