// PNG export renderer (code-split). This module is loaded via dynamic
// import() from the Export panel only, so the Preview first paint never
// downloads or parses the encoder path.
//
// Contract: the dithered frame is encoded NATIVE - one dot per pixel, no
// upscale - as an indexed PNG with the palette's exact RGB triplets. The
// encoder itself chooses 1-bit for two colours and 4-bit up to sixteen, so a
// 2000×2000 mono export is a few hundred KB at most and every dot survives.

import type { ConvertFrame } from './dither';
import { downloadBlob } from './download';
import type { PaletteId } from '../types';
import { paletteOf } from './palette';
import { frameColors, indicesToRgba } from './raster';
import { encodeIndexedPng } from './pngEncode';
import type { DeflateFn } from './pngEncode';

// Palette bytes, dark -> light, as the encoder wants them (RGB triplets). The
// frame's own palette wins: the colour path must export exactly the bytes the
// preview painted, never a re-derived approximation.
export function framePaletteBytes(frame: ConvertFrame, paletteId: PaletteId): Uint8Array {
  if (frame.palette !== undefined && frame.palette.length >= 6) {
    return new Uint8Array(frame.palette);
  }
  const colors = paletteOf(paletteId).colors;
  const out = new Uint8Array(colors.length * 3);
  colors.forEach((color, index) => {
    out[index * 3] = color[0];
    out[index * 3 + 1] = color[1];
    out[index * 3 + 2] = color[2];
  });
  return out;
}

type Level9Loader = () => Promise<{ deflateLevel9: DeflateFn }>;

// Resolves the level-9 deflate via dynamic import so fflate ships in its own
// chunk (never in the main bundle or the initial PNG chunk). Returns
// undefined when the chunk cannot load; the caller then falls back to the
// CompressionStream default inside encodeIndexedPng. The loader parameter
// exists only as a test seam for the chunk-failure path.
export async function resolveLevel9Deflate(
  load: Level9Loader = () => import('./pngDeflateLevel9'),
): Promise<DeflateFn | undefined> {
  try {
    const mod = await load();
    return mod.deflateLevel9;
  } catch {
    return undefined;
  }
}

// Encodes the frame to PNG bytes (no DOM, testable): the frame's exact palette
// (adaptive colour or fixed), adaptive filtering, level-9 deflate when
// available.
export async function encodeDitherPng(
  frame: ConvertFrame,
  paletteId: PaletteId,
  level9?: DeflateFn,
): Promise<Uint8Array> {
  const palette = framePaletteBytes(frame, paletteId);
  if (level9 !== undefined) {
    try {
      return await encodeIndexedPng(frame.indices, frame.width, frame.height, palette, level9);
    } catch {
      // The level-9 chunk loaded but failed at encode time: retry over the
      // same index raster with the CompressionStream default.
    }
  }
  return encodeIndexedPng(frame.indices, frame.width, frame.height, palette);
}

export async function downloadDitherPng(
  filename: string,
  frame: ConvertFrame,
  paletteId: PaletteId,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  if (!isCurrent()) return;
  const level9 = await resolveLevel9Deflate();
  if (!isCurrent()) return;
  let bytes: Uint8Array;
  try {
    bytes = await encodeDitherPng(frame, paletteId, level9);
  } catch {
    // Last resort (no fflate chunk AND no CompressionStream): let the browser
    // encode a canvas painted with the same indices and palette. The raster is
    // identical; only the compression path differs.
    if (!isCurrent()) return;
    const canvas = renderDitherCanvas(frame, paletteId);
    const blob = await canvasToBlob(canvas);
    if (isCurrent()) downloadBlob(blob, filename);
    return;
  }
  // Copy into a fresh buffer: Blob parts require an ArrayBuffer-backed view.
  if (isCurrent()) downloadBlob(new Blob([new Uint8Array(bytes)], { type: 'image/png' }), filename);
}

// Offscreen canvas of the native raster, used only by the toBlob fallback.
export function renderDitherCanvas(frame: ConvertFrame, paletteId: PaletteId): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = frame.width;
  canvas.height = frame.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d context unavailable');
  const image = ctx.createImageData(frame.width, frame.height);
  indicesToRgba(frame.indices, frameColors(frame, paletteId), image.data);
  ctx.putImageData(image, 0, 0);
  return canvas;
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('PNG encoding failed'));
    }, 'image/png');
  });
}
