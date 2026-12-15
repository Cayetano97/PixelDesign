// Image intake helpers. Pure limit math lives in limits.ts; this module
// handles the browser-only decode/downscale/readback steps.

import { assertOutputPixelBudget, computeDownscale } from './limits';

export interface LoadedImage {
  bitmap: ImageBitmap;
  width: number;
  height: number;
  downscaled: boolean;
}

// Sampling scale for conversion readback. Dithering works at pixel
// granularity: one sample per OUTPUT pixel, so the proxy is exactly the output
// raster (no supersampling). A high-quality resample to that size is itself
// the low-pass filter the dither needs, and it keeps the readback bounded by
// the output budget instead of the source size.
export const SAMPLE_SCALE = 1;

export interface PreviewTarget {
  cols: number;
  rows: number;
  supersample?: number;
}

// Proxy size for a conversion: cols*S x rows*S. There is deliberately no width
// cap: capping here would silently change the aspect ratio, and therefore the
// derived rows, on high-resolution outputs.
export function computePreviewSize(
  cols: number,
  rows: number,
  supersample: number = SAMPLE_SCALE,
): { width: number; height: number } {
  assertOutputPixelBudget(cols, rows);
  const ss = supersample > 0 ? supersample : SAMPLE_SCALE;
  const width = Math.max(1, Math.round(Math.max(1, Math.floor(cols)) * ss));
  const height = Math.max(1, Math.round(Math.max(1, Math.floor(rows)) * ss));
  return { width, height };
}

function drawToCanvas(
  source: ImageBitmap | HTMLCanvasElement,
  width: number,
  height: number,
): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
} {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d context unavailable');
  // High-quality downscale: the dither sampler needs an anti-aliased average
  // per output pixel, so thin lines survive instead of shimmering.
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, width, height);
  return { canvas, ctx };
}

// Decode a file, auto-downscaling when the max edge exceeds 4096px OR the
// file exceeds 15MB (scaled to fit, aspect preserved, dims always shrink).
// Truthful: downscaled:true only with smaller WxH via computeDownscale.
// Orientation is browser pass-through (default createImageBitmap behavior,
// no EXIF parsing; appearance may vary by browser). Animated inputs decode
// to the first frame only (browser-dependent); callers surface
// errors:animatedFirstFrame via isAnimatedCandidate for GIF/WebP.
// Never persists bytes; the bitmap lives in memory only.
//
// Measurement methodology (fixed local fixtures, no universal claims):
// decode = createImageBitmap(file), resize = canvas drawImage+second
// createImageBitmap, convert = worker dither pass. Record browser/version,
// dims, and the three timings separately in test logs (see images.test.ts
// file-size downscale log and e2e preview-intake measurement). Example on
// Chromium 141 (arm64, 2026-09-25, 1x1 PNG): decode ~2ms, resize ~1ms,
// convert ~3ms - environment-specific, not a budget promise.
export async function loadImageFile(file: File): Promise<LoadedImage> {
  const decoded = await createImageBitmap(file);
  try {
    const target = computeDownscale(decoded.width, decoded.height, file.size);
    if (!target.downscaled) {
      return { bitmap: decoded, width: decoded.width, height: decoded.height, downscaled: false };
    }
    const { canvas } = drawToCanvas(decoded, target.width, target.height);
    decoded.close();
    const scaled = await createImageBitmap(canvas);
    return { bitmap: scaled, width: target.width, height: target.height, downscaled: true };
  } catch (err) {
    decoded.close();
    throw err;
  }
}

// Animated-candidate heuristic for the first-frame notice. GIF is almost
// always animated; WebP animation exists but static WebP is common, so the
// notice wording stays conditional ("may be animated"). PNG/JPEG are excluded
// to avoid false positives on the dominant static fixtures (APNG detection
// without a codec is unreliable; docs note APNG also collapses to the first
// frame browser-dependently). No bundled codec; single-frame decode only.
export function isAnimatedCandidate(file: Pick<File, 'type' | 'name'>): boolean {
  const type = file.type.toLowerCase();
  if (type === 'image/gif' || type === 'image/webp') return true;
  const name = file.name.toLowerCase();
  return name.endsWith('.gif') || name.endsWith('.webp');
}

// A transferred pixel buffer is neutered (byteLength 0). Callers can reuse
// the original buffer when it survived and re-read only when detached.
export function isPixelBufferDetached(pixels: ImageData): boolean {
  return pixels.data.buffer.byteLength === 0;
}

// Conversion readback. Without a target this is the legacy full-res path
// (kept for backward compatibility). With a target (cols/rows) it draws the
// bitmap into a small cols x rows proxy using the existing high-smoothing
// drawToCanvas, then returns that ImageData: exactly one sample per output
// pixel for the dither pass.
// 12MP full-res draw+get (~48MB) becomes ~50k pixels (~200KB), a 10-50x+
// reduction on both the main-thread readback and the worker sweep.
export function bitmapToImageData(bitmap: ImageBitmap, target?: PreviewTarget): ImageData {
  if (!target) {
    const { ctx } = drawToCanvas(bitmap, bitmap.width, bitmap.height);
    return ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  }
  const { width, height } = computePreviewSize(target.cols, target.rows, target.supersample);
  const { ctx } = drawToCanvas(bitmap, width, height);
  return ctx.getImageData(0, 0, width, height);
}
