// Core image edits and transforms. Pure geometry/tonal math plus one
// thin canvas adapter; the source bitmap is only ever read via drawImage
// (never mutated, never persisted - settings/edit values only).
//
// Pipeline order (locked by planEdits + editedBitmapToImageData, tested):
//   1. CROP (normalized source rect) -> 2. ROTATE/FLIP -> 3. OUTPUT raster
//   size (square pixels) -> 4. TONAL (brightness/contrast/saturation/gamma/
//   invert) -> 5. ALPHA composite over the selected background -> ImageData.
// Tonal work runs on the small output-sized raster, never full-res (same
// readback rationale as images.ts: the worker sweep stays sub-frame).
//
// Crop is stored normalized (0..1 fractions of the source, pre-rotation) so
// it is resolution-independent and persists safely as values only. Output
// pixels are square, so there is no character-aspect correction any more.

import { computeRows } from './dither';
import { SAMPLE_SCALE, computePreviewSize } from './images';
import { assertOutputPixelBudget } from './limits';

export type RotateDeg = 0 | 90 | 180 | 270;

export type CompositeBg = 'black' | 'white';

// Normalized crop rect: fractions of the source dimensions, pre-rotation.
// null means the full frame (also what a full-frame rect sanitizes to, so
// touching crop inputs without narrowing keeps the conversion key stable).
export interface CropNorm {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ImageEdits {
  crop: CropNorm | null;
  rotate: RotateDeg;
  flipH: boolean;
  flipV: boolean;
  // Tonal adjustments, applied per pixel on the small raster in this order:
  // composite -> brightness -> contrast -> saturation -> gamma -> invert.
  brightness: number;
  contrast: number;
  saturation: number;
  gamma: number;
  invert: boolean;
  // Selectable compositing background for transparent pixels (alpha is
  // ignored by the sampler, so transparent samples must become explicit).
  background: CompositeBg;
}

export const BRIGHTNESS_MIN = -100;
export const BRIGHTNESS_MAX = 100;
export const CONTRAST_MIN = -100;
export const CONTRAST_MAX = 100;
export const SATURATION_MIN = 0;
export const SATURATION_MAX = 200;
export const GAMMA_MIN = 0.2;
export const GAMMA_MAX = 3;

export const DEFAULT_EDITS: ImageEdits = {
  crop: null,
  rotate: 0,
  flipH: false,
  flipV: false,
  brightness: 0,
  contrast: 0,
  saturation: 100,
  gamma: 1,
  invert: false,
  background: 'black',
};

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

// Round to 2dp so slider steps (0.1 gamma) key stably.
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function sanitizeRotate(raw: unknown): RotateDeg {
  return raw === 90 || raw === 180 || raw === 270 ? raw : 0;
}

export function isCompositeBg(raw: unknown): raw is CompositeBg {
  return raw === 'black' || raw === 'white';
}

// Full-frame (or invalid) rects sanitize to null so the default fast path
// and a stable conversion key survive untouched crop inputs.
export function sanitizeCrop(raw: unknown): CropNorm | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object') return null;
  const rect = raw as Partial<CropNorm>;
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.w) ||
    !Number.isFinite(rect.h)
  ) {
    return null;
  }
  const x = clampNumber(rect.x as number, 0, 1, 0);
  const y = clampNumber(rect.y as number, 0, 1, 0);
  const w = Math.min(clampNumber(rect.w as number, 0.05, 1, 1), 1 - x);
  const h = Math.min(clampNumber(rect.h as number, 0.05, 1, 1), 1 - y);
  if (x <= 0 && y <= 0 && w >= 1 && h >= 1) return null;
  return { x, y, w, h };
}

export function sanitizeEdits(raw: Partial<ImageEdits> | undefined | null): ImageEdits {
  const base = raw ?? {};
  return {
    crop: sanitizeCrop(base.crop),
    rotate: sanitizeRotate(base.rotate),
    flipH: base.flipH === true,
    flipV: base.flipV === true,
    brightness: clampNumber(
      typeof base.brightness === 'number' ? base.brightness : 0,
      BRIGHTNESS_MIN,
      BRIGHTNESS_MAX,
      0,
    ),
    contrast: clampNumber(
      typeof base.contrast === 'number' ? base.contrast : 0,
      CONTRAST_MIN,
      CONTRAST_MAX,
      0,
    ),
    saturation: clampNumber(
      typeof base.saturation === 'number' ? base.saturation : 100,
      SATURATION_MIN,
      SATURATION_MAX,
      100,
    ),
    gamma: round2(
      clampNumber(typeof base.gamma === 'number' ? base.gamma : 1, GAMMA_MIN, GAMMA_MAX, 1),
    ),
    invert: base.invert === true,
    background: isCompositeBg(base.background) ? base.background : 'black',
  };
}

export function isDefaultEdits(edits: ImageEdits): boolean {
  return (
    edits.crop === null &&
    edits.rotate === 0 &&
    edits.flipH === false &&
    edits.flipV === false &&
    edits.brightness === 0 &&
    edits.contrast === 0 &&
    edits.saturation === 100 &&
    edits.gamma === 1 &&
    edits.invert === false &&
    edits.background === 'black'
  );
}

// Stable conversion-key fragment. Empty for default edits so untouched edits
// keep the conversion key short.
export function editsKey(edits: ImageEdits): string {
  if (isDefaultEdits(edits)) return '';
  const crop = edits.crop
    ? `${round2(edits.crop.x)}.${round2(edits.crop.y)}.${round2(edits.crop.w)}.${round2(edits.crop.h)}`
    : 'full';
  const geo = `${edits.rotate}${edits.flipH ? 'h' : ''}${edits.flipV ? 'v' : ''}`;
  const tonal = `${edits.brightness},${edits.contrast},${edits.saturation},${edits.gamma},${edits.invert ? 1 : 0}`;
  return `:e${crop}|${geo}|${tonal}|${edits.background}`;
}

export interface CropPixels {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

// Stage 1 (CROP): normalized rect -> integer source pixels. Clamped inside
// the source so a persisted rect can never read out of bounds.
export function resolveCropPixels(srcW: number, srcH: number, crop: CropNorm | null): CropPixels {
  if (!crop || srcW <= 0 || srcH <= 0) {
    return { sx: 0, sy: 0, sw: Math.max(1, srcW), sh: Math.max(1, srcH) };
  }
  const sx = Math.min(srcW - 1, Math.max(0, Math.floor(crop.x * srcW)));
  const sy = Math.min(srcH - 1, Math.max(0, Math.floor(crop.y * srcH)));
  const sw = Math.max(1, Math.min(srcW - sx, Math.round(crop.w * srcW)));
  const sh = Math.max(1, Math.min(srcH - sy, Math.round(crop.h * srcH)));
  return { sx, sy, sw, sh };
}

// Stage 2 (ROTATE/FLIP): post-crop edited size. Flips never change dims;
// 90/270 swap width and height.
export function computeEditedSize(
  srcW: number,
  srcH: number,
  edits: Pick<ImageEdits, 'crop' | 'rotate'>,
): { width: number; height: number } {
  const rect = resolveCropPixels(srcW, srcH, edits.crop);
  if (edits.rotate === 90 || edits.rotate === 270) {
    return { width: rect.sh, height: rect.sw };
  }
  return { width: rect.sw, height: rect.sh };
}

// Stage 3 (OUTPUT SIZE): rows derive from the edited size with square pixels
// (never double-applied: the worker receives these explicit rows against the
// pre-sized proxy).
export function computeEditedRows(width: number, height: number, cols: number): number {
  return computeRows(width, height, cols);
}

export interface EditPlan {
  srcRect: CropPixels;
  editedW: number;
  editedH: number;
  rows: number;
  proxyW: number;
  proxyH: number;
}

// Pure order lock for stages 1-3: crop -> rotate/flip dims -> output rows.
// Validates the output budget BEFORE any canvas allocation (callers must not
// createElement before this returns).
export function planEdits(srcW: number, srcH: number, cols: number, edits: ImageEdits): EditPlan {
  const clean = sanitizeEdits(edits);
  const srcRect = resolveCropPixels(srcW, srcH, clean.crop);
  const { width: editedW, height: editedH } = computeEditedSize(srcW, srcH, clean);
  const rows = computeEditedRows(editedW, editedH, cols);
  assertOutputPixelBudget(cols, rows);
  const { width: proxyW, height: proxyH } = computePreviewSize(cols, rows, SAMPLE_SCALE);
  return { srcRect, editedW, editedH, rows, proxyW, proxyH };
}

// Stages 4-5 (TONAL + ALPHA composite) on the small proxy buffer, in place.
// Order per channel: composite over the selected background first (so
// transparent pixels become explicit instead of sampled-as-black), then
// brightness (percent of 255), contrast (linear pivot at 128), saturation
// (Rec.709 gray pivot), gamma (power curve), invert last. Output alpha is
// forced opaque: the buffer is composited, not transparent.
export function applyTonalAndComposite(data: Uint8ClampedArray, edits: ImageEdits): void {
  const clean = sanitizeEdits(edits);
  const bgV = clean.background === 'white' ? 255 : 0;
  const brightAdd = clean.brightness * 2.55;
  const contrastF = 1 + clean.contrast / 100;
  const satF = clean.saturation / 100;
  const gamma = clean.gamma;
  const invert = clean.invert;
  for (let i = 0; i + 3 < data.length + 1; i += 4) {
    const a = (data[i + 3] as number) / 255;
    let r = (data[i] as number) * a + bgV * (1 - a);
    let g = (data[i + 1] as number) * a + bgV * (1 - a);
    let b = (data[i + 2] as number) * a + bgV * (1 - a);
    r += brightAdd;
    g += brightAdd;
    b += brightAdd;
    r = (r - 128) * contrastF + 128;
    g = (g - 128) * contrastF + 128;
    b = (b - 128) * contrastF + 128;
    const gray = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = gray + (r - gray) * satF;
    g = gray + (g - gray) * satF;
    b = gray + (b - gray) * satF;
    if (gamma !== 1) {
      r = 255 * Math.pow(Math.max(0, r) / 255, gamma);
      g = 255 * Math.pow(Math.max(0, g) / 255, gamma);
      b = 255 * Math.pow(Math.max(0, b) / 255, gamma);
    }
    if (invert) {
      r = 255 - r;
      g = 255 - g;
      b = 255 - b;
    }
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = 255;
  }
}

// Full adapter: geometric draw of the source bitmap into the small output
// raster (high smoothing, like images.ts), then tonal+composite on the
// readback. The bitmap is only read; it is never mutated, closed, or
// persisted.
export function editedBitmapToImageData(
  bitmap: ImageBitmap,
  cols: number,
  edits: ImageEdits,
  supersample: number = SAMPLE_SCALE,
): ImageData {
  const clean = sanitizeEdits(edits);
  // Budget validation first: planEdits throws before any canvas exists.
  const plan = planEdits(bitmap.width, bitmap.height, cols, clean);
  const { width: proxyW, height: proxyH } = (() => {
    if (supersample === SAMPLE_SCALE) {
      return { width: plan.proxyW, height: plan.proxyH };
    }
    return computePreviewSize(cols, plan.rows, supersample);
  })();
  const canvas = document.createElement('canvas');
  canvas.width = proxyW;
  canvas.height = proxyH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d context unavailable');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const { sx, sy, sw, sh } = plan.srcRect;
  ctx.save();
  ctx.translate(proxyW / 2, proxyH / 2);
  ctx.rotate((clean.rotate * Math.PI) / 180);
  ctx.scale(clean.flipH ? -1 : 1, clean.flipV ? -1 : 1);
  if (clean.rotate === 90 || clean.rotate === 270) {
    // Drawn rect is transposed: the rotation maps it back onto proxyW x proxyH.
    ctx.drawImage(bitmap, sx, sy, sw, sh, -proxyH / 2, -proxyW / 2, proxyH, proxyW);
  } else {
    ctx.drawImage(bitmap, sx, sy, sw, sh, -proxyW / 2, -proxyH / 2, proxyW, proxyH);
  }
  ctx.restore();
  const pixels = ctx.getImageData(0, 0, proxyW, proxyH);
  applyTonalAndComposite(pixels.data, clean);
  return pixels;
}
