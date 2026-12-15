import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// jsdom lacks matchMedia: default to "no preference" (tests override per case).
if (typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

// jsdom has no Canvas 2D implementation: stub a no-op context so components
// can run their paint path (pixel math is covered by lib unit tests).
function createContextStub(canvas: HTMLCanvasElement): unknown {
  const state: Record<string, unknown> = { canvas };
  const makeImageData = (width: number, height: number): ImageData => ({
    width,
    height,
    data: new Uint8ClampedArray(width * height * 4),
    colorSpace: 'srgb',
  });
  return new Proxy(state, {
    get: (target, prop: string) => {
      if (prop === 'measureText') return () => ({ width: 10 });
      if (prop === 'createImageData') return makeImageData;
      if (prop === 'getImageData')
        return (_x: number, _y: number, w: number, h: number) => makeImageData(w, h);
      if (prop in target) return target[prop];
      return () => undefined;
    },
    set: (target, prop: string, value: unknown) => {
      target[prop] = value;
      return true;
    },
  });
}

Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
  configurable: true,
  writable: true,
  value: function getContextStub(this: HTMLCanvasElement) {
    return createContextStub(this);
  },
});

afterEach(() => {
  cleanup();
});
