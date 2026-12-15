// Pure dithering math. Imported by the Worker (thin adapter in
// src/workers/dither.worker.ts) and directly by unit tests, so the mapping
// stays testable without spawning a Worker.
//
// The style contract follows the dithering literature:
// - Error diffusion (Floyd-Steinberg 1976, Atkinson 1980s, Stucki 1981)
//   quantises each pixel and pushes the residual to neighbours; faithful tone,
//   organic grain. Floyd-Steinberg is the documented default for photographs.
// - Ordered dithering (Bayer 1973, blue noise / Ulichney 1993) compares each
//   pixel against a fixed threshold matrix; the pattern is stable and visible
//   with Bayer, pattern-free with blue noise.
// - Plain threshold is nearest-level quantisation, for hard-edged graphics.
//
// Two colour models share the same algorithms:
// - Luminance (fixed ink/paper palettes): one tone per pixel mapped onto the
//   palette's uniform levels. This is the 1-bit identity and stays untouched.
// - Adaptive colour (`colors` present): a palette extracted from the raster
//   (5-bit histogram + weighted median cut) is used to dither the image in RGB,
//   so the artifact keeps the source's own colours. Error diffusion carries a
//   per-channel error vector, ordered algorithms shift each channel by a
//   palette-derived threshold offset, and nearest-colour lookup runs through a
//   32×32×32 LUT so the hot loop is O(1) per pixel.
//
// Two implementation choices worth stating:
// 1. Diffusion is serpentine (alternating scan direction), which removes the
//    directional "worm" artifacts of a single-direction sweep.
// 2. Ordered thresholds are normalised to a uniform [0, 1) value
//    ((rank + 0.5) / N), so N-level quantisation keeps the expected tone:
//    E[index] = luminance × (levels − 1) for any levels.

import type { ConvertProgress, ConvertResponse, DitherAlgorithm, EdgeKind } from '../types';
import { assertOutputPixelBudget } from './limits';

export const DITHER_ALGORITHMS: readonly DitherAlgorithm[] = [
  'floyd',
  'atkinson',
  'stucki',
  'sierra',
  'burkes',
  'jjn',
  'bayer4',
  'bayer8',
  'bluenoise',
  'halftone',
  'threshold',
];

export const EDGE_KINDS: readonly EdgeKind[] = ['off', 'sobel'];

export function isDitherAlgorithm(raw: unknown): raw is DitherAlgorithm {
  return typeof raw === 'string' && (DITHER_ALGORITHMS as readonly string[]).includes(raw);
}

export function isEdgeKind(raw: unknown): raw is EdgeKind {
  return raw === 'off' || raw === 'sobel';
}

export interface PixelBuffer {
  readonly width: number;
  readonly height: number;
  readonly data: ArrayLike<number>;
}

export interface DitherOptions {
  // Output raster size in pixels (the quantised grid).
  width: number;
  height: number;
  // Palette entry count the grid is quantised to (2, 3, or 4 in practice).
  levels: number;
  algorithm: DitherAlgorithm;
  // Explicit only: absent or unknown means 'off', never auto-selected.
  edge?: EdgeKind;
  // Adaptive colour palette size. Present only for the `original` palette:
  // the raster is dithered in RGB against a palette extracted from the image,
  // and the resulting palette travels back with the frame.
  colors?: number;
  // Explicit palette (RGB triplets) for the custom-hex path. Validated to
  // 2..256 entries; invalid bytes fall back to adaptive extraction.
  paletteRgb?: Uint8Array;
  // Optional per-row progress. Additive and advisory: with no callback the
  // conversion pays nothing and its output is byte-identical.
  onProgress?: (info: ConvertProgress) => void;
}

export interface DitherFrame {
  width: number;
  height: number;
  levels: number;
  // One palette index per pixel, row-major, values in [0, levels).
  indices: Uint8Array;
  // Adaptive colour path only: RGB triplets, one per index (3 × levels bytes).
  palette?: Uint8Array;
}

export type ConvertFrame = Omit<ConvertResponse, 'id'>;

// ---------------------------------------------------------------------------
// Luminance
// ---------------------------------------------------------------------------

// sRGB transfer LUTs, built once at module load (never inside the loop).
// Weighted linear parts let the hot loop do 3 lookups + 2 adds, no pow.
const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i += 1) {
  const c = i / 255;
  SRGB_TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
const LIN_R = new Float32Array(256);
const LIN_G = new Float32Array(256);
const LIN_B = new Float32Array(256);
for (let i = 0; i < 256; i += 1) {
  const lin = SRGB_TO_LINEAR[i] as number;
  LIN_R[i] = 0.2126 * lin;
  LIN_G[i] = 0.7152 * lin;
  LIN_B[i] = 0.0722 * lin;
}
// Linear -> perceptual (sRGB encode), 1024 steps. The hot loop indexes this
// instead of calling Math.pow per pixel.
const LINEAR_TO_PERCEPTUAL = new Float32Array(1024);
for (let i = 0; i < 1024; i += 1) {
  const l = i / 1023;
  LINEAR_TO_PERCEPTUAL[i] = l <= 0.0031308 ? 12.92 * l : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
}

function linearToPerceptual(lin: number): number {
  let idx = (lin * 1023 + 0.5) | 0;
  if (idx < 0) idx = 0;
  else if (idx > 1023) idx = 1023;
  return LINEAR_TO_PERCEPTUAL[idx] as number;
}

// Perceptual Rec.709 with sRGB handling. Inputs are 0..255 sRGB bytes; output
// is 0..1 perceptual gray. Grays round-trip exactly, so achromatic tests are
// unaffected. Perceptual (gamma-encoded) space is the right threshold domain
// for dithering: equal steps look equal, and mid-gray stays mid-gray.
export function perceptualLuminance(r: number, g: number, b: number): number {
  const ri = r < 0 ? 0 : r > 255 ? 255 : r | 0;
  const gi = g < 0 ? 0 : g > 255 ? 255 : g | 0;
  const bi = b < 0 ? 0 : b > 255 ? 255 : b | 0;
  return linearToPerceptual((LIN_R[ri] as number) + (LIN_G[gi] as number) + (LIN_B[bi] as number));
}

// Rows derived for square output pixels: cols × (h / w), no character aspect.
export function computeRows(imageWidth: number, imageHeight: number, cols: number): number {
  if (imageWidth <= 0 || imageHeight <= 0 || cols <= 0) return 1;
  return Math.max(1, Math.round(((cols * imageHeight) / imageWidth) * 1));
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// ---------------------------------------------------------------------------
// Sampling
// ---------------------------------------------------------------------------

// Averages each grid cell of the source buffer down to one luminance value.
// On the normal path the proxy is already width × height, so every cell is a
// single pixel; the rect path keeps direct callers (and tests) working with
// arbitrary source sizes.
export function sampleLuminance(pixels: PixelBuffer, width: number, height: number): Float32Array {
  const { width: bufW, height: bufH } = pixels;
  const data = pixels.data;
  const binW = bufW / width;
  const binH = bufH / height;
  const xStart = new Int32Array(width);
  const xEnd = new Int32Array(width);
  for (let cx = 0; cx < width; cx += 1) {
    const x0 = Math.floor(cx * binW);
    xStart[cx] = x0;
    xEnd[cx] = Math.max(x0 + 1, Math.min(bufW, Math.floor((cx + 1) * binW)));
  }
  const yStart = new Int32Array(height);
  const yEnd = new Int32Array(height);
  for (let cy = 0; cy < height; cy += 1) {
    const y0 = Math.floor(cy * binH);
    yStart[cy] = y0;
    yEnd[cy] = Math.max(y0 + 1, Math.min(bufH, Math.floor((cy + 1) * binH)));
  }

  const lums = new Float32Array(width * height);
  for (let cy = 0; cy < height; cy += 1) {
    const y0 = yStart[cy] as number;
    const y1 = yEnd[cy] as number;
    for (let cx = 0; cx < width; cx += 1) {
      const x0 = xStart[cx] as number;
      const x1 = xEnd[cx] as number;
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        const oBase = y * bufW * 4;
        for (let x = x0; x < x1; x += 1) {
          const o = oBase + x * 4;
          sum += linearToPerceptual(
            (LIN_R[data[o] as number] as number) +
              (LIN_G[data[o + 1] as number] as number) +
              (LIN_B[data[o + 2] as number] as number),
          );
          count += 1;
        }
      }
      lums[cy * width + cx] = count > 0 ? sum / count : 0;
    }
  }
  return lums;
}

// ---------------------------------------------------------------------------
// Colour sampling
// ---------------------------------------------------------------------------

// Strips (or averages) the RGBA proxy into an RGB byte raster: 3 bytes per
// output pixel, one sample per dot. On the normal path the proxy is already
// width × height, so this is an alpha strip and the loop is a linear copy.
export function sampleRgb(pixels: PixelBuffer, width: number, height: number): Uint8ClampedArray {
  const { width: bufW, height: bufH } = pixels;
  const data = pixels.data;
  const out = new Uint8ClampedArray(width * height * 3);
  if (bufW === width && bufH === height) {
    for (let s = 0, o = 0; o < out.length; s += 4, o += 3) {
      out[o] = data[s] as number;
      out[o + 1] = data[s + 1] as number;
      out[o + 2] = data[s + 2] as number;
    }
    return out;
  }
  const binW = bufW / width;
  const binH = bufH / height;
  const xStart = new Int32Array(width);
  const xEnd = new Int32Array(width);
  for (let cx = 0; cx < width; cx += 1) {
    const x0 = Math.floor(cx * binW);
    xStart[cx] = x0;
    xEnd[cx] = Math.max(x0 + 1, Math.min(bufW, Math.floor((cx + 1) * binW)));
  }
  const yStart = new Int32Array(height);
  const yEnd = new Int32Array(height);
  for (let cy = 0; cy < height; cy += 1) {
    const y0 = Math.floor(cy * binH);
    yStart[cy] = y0;
    yEnd[cy] = Math.max(y0 + 1, Math.min(bufH, Math.floor((cy + 1) * binH)));
  }
  for (let cy = 0; cy < height; cy += 1) {
    const y0 = yStart[cy] as number;
    const y1 = yEnd[cy] as number;
    for (let cx = 0; cx < width; cx += 1) {
      const x0 = xStart[cx] as number;
      const x1 = xEnd[cx] as number;
      let r = 0;
      let g = 0;
      let b = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        const oBase = y * bufW * 4;
        for (let x = x0; x < x1; x += 1) {
          const o = oBase + x * 4;
          r += data[o] as number;
          g += data[o + 1] as number;
          b += data[o + 2] as number;
          count += 1;
        }
      }
      const o = (cy * width + cx) * 3;
      const denom = count > 0 ? count : 1;
      out[o] = Math.round(r / denom);
      out[o + 1] = Math.round(g / denom);
      out[o + 2] = Math.round(b / denom);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Adaptive palette (colour identity)
// ---------------------------------------------------------------------------

export const MAX_PALETTE_COLORS = 256;
// 5 bits per channel: 32³ buckets, the same resolution the nearest-colour LUT
// uses, so palette extraction and quantisation agree on what "the same colour"
// means.
const HIST_BITS = 5;
const HIST_SIDE = 1 << HIST_BITS;
const HIST_SIZE = HIST_SIDE ** 3;
const HIST_MASK = HIST_SIDE - 1;
// Histogram sampling cap: palette quality stops improving long before every
// pixel of a 16M-dot raster is bucketed, and the cap keeps analysis bounded.
const HIST_MAX_SAMPLES = 1 << 18;

export interface ColorBin {
  r: number;
  g: number;
  b: number;
  count: number;
}

// Groups pixels into 5-bit buckets, averaging the exact colours inside each so
// a bucket is a colour, not a cube centre.
export function buildColorHistogram(rgb: ArrayLike<number>, pixelCount: number): ColorBin[] {
  const counts = new Uint32Array(HIST_SIZE);
  const sumR = new Float64Array(HIST_SIZE);
  const sumG = new Float64Array(HIST_SIZE);
  const sumB = new Float64Array(HIST_SIZE);
  const stride = Math.max(1, Math.ceil(pixelCount / HIST_MAX_SAMPLES));
  for (let p = 0; p < pixelCount; p += stride) {
    const o = p * 3;
    const r = rgb[o] as number;
    const g = rgb[o + 1] as number;
    const b = rgb[o + 2] as number;
    const key =
      (((r >> (8 - HIST_BITS)) & HIST_MASK) << (HIST_BITS * 2)) |
      (((g >> (8 - HIST_BITS)) & HIST_MASK) << HIST_BITS) |
      ((b >> (8 - HIST_BITS)) & HIST_MASK);
    counts[key] = (counts[key] as number) + 1;
    sumR[key] = (sumR[key] as number) + r;
    sumG[key] = (sumG[key] as number) + g;
    sumB[key] = (sumB[key] as number) + b;
  }
  const bins: ColorBin[] = [];
  for (let key = 0; key < HIST_SIZE; key += 1) {
    const count = counts[key] as number;
    if (count === 0) continue;
    bins.push({
      r: (sumR[key] as number) / count,
      g: (sumG[key] as number) / count,
      b: (sumB[key] as number) / count,
      count,
    });
  }
  return bins;
}

interface ColorBox {
  bins: ColorBin[];
  // Weighted variance of the box's own colours, used to pick the next split.
  score: number;
  // 0 = r, 1 = g, 2 = b.
  channel: 0 | 1 | 2;
}

function makeColorBox(bins: ColorBin[]): ColorBox {
  let total = 0;
  let meanR = 0;
  let meanG = 0;
  let meanB = 0;
  for (const bin of bins) {
    total += bin.count;
    meanR += bin.r * bin.count;
    meanG += bin.g * bin.count;
    meanB += bin.b * bin.count;
  }
  meanR /= total;
  meanG /= total;
  meanB /= total;
  let varR = 0;
  let varG = 0;
  let varB = 0;
  for (const bin of bins) {
    varR += (bin.r - meanR) ** 2 * bin.count;
    varG += (bin.g - meanG) ** 2 * bin.count;
    varB += (bin.b - meanB) ** 2 * bin.count;
  }
  const channel: 0 | 1 | 2 = varR >= varG && varR >= varB ? 0 : varG >= varB ? 1 : 2;
  return { bins, score: bins.length > 1 ? varR + varG + varB : 0, channel };
}

function boxMean(box: ColorBox): [number, number, number] {
  let total = 0;
  let r = 0;
  let g = 0;
  let b = 0;
  for (const bin of box.bins) {
    total += bin.count;
    r += bin.r * bin.count;
    g += bin.g * bin.count;
    b += bin.b * bin.count;
  }
  const denom = total > 0 ? total : 1;
  return [Math.round(r / denom), Math.round(g / denom), Math.round(b / denom)];
}

// Weighted median cut: repeatedly split the box with the highest weighted
// variance along its widest channel, at the weighted median. Deterministic and
// area-preserving, so large flat regions keep their own colour.
export function medianCutPalette(bins: ColorBin[], count: number): number[][] {
  if (bins.length === 0) {
    return [
      [0, 0, 0],
      [255, 255, 255],
    ];
  }
  const boxes: ColorBox[] = [makeColorBox(bins)];
  while (boxes.length < count) {
    let target = 0;
    for (let i = 1; i < boxes.length; i += 1) {
      if ((boxes[i] as ColorBox).score > (boxes[target] as ColorBox).score) target = i;
    }
    const box = boxes[target] as ColorBox;
    if (box.score === 0) break;
    const key = box.channel === 0 ? 'r' : box.channel === 1 ? 'g' : 'b';
    const sorted = [...box.bins].sort((a, b) => a[key] - b[key]);
    let total = 0;
    for (const bin of sorted) total += bin.count;
    const half = total / 2;
    let acc = 0;
    let split = 1;
    for (let i = 0; i < sorted.length - 1; i += 1) {
      acc += (sorted[i] as ColorBin).count;
      split = i + 1;
      if (acc >= half) break;
    }
    boxes.splice(
      target,
      1,
      makeColorBox(sorted.slice(0, split)),
      makeColorBox(sorted.slice(split)),
    );
  }
  return boxes.map(boxMean);
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

// Duotone/tri-tone screen palette (2-4 inks). A box mean turns a vivid sky and
// white clouds into muddy slate, so small screens keep the image's exact
// dominant inks: the mode of the dark third is the ink, the mode of the
// brightest tenth is the paper, and any remaining slots are filled with the
// most popular colours spaced away from those two.
export function screenPalette(bins: ColorBin[], count: number): number[][] {
  if (bins.length === 0) {
    return [
      [0, 0, 0],
      [255, 255, 255],
    ];
  }
  const luma = (bin: ColorBin): number => 0.2126 * bin.r + 0.7152 * bin.g + 0.0722 * bin.b;
  const byLum = [...bins].sort((a, b) => luma(a) - luma(b));
  const floorIndex = Math.min(byLum.length - 1, Math.floor(byLum.length * 0.35));
  const brightStart = Math.min(byLum.length - 1, Math.max(0, Math.ceil(byLum.length * 0.9)));

  const modeWithin = (from: number, to: number): ColorBin => {
    let best = byLum[from] as ColorBin;
    for (let i = from; i <= to; i += 1) {
      const bin = byLum[i] as ColorBin;
      if (bin.count > best.count) best = bin;
    }
    return best;
  };
  const ink = modeWithin(0, floorIndex);
  const paper = modeWithin(brightStart, byLum.length - 1);

  const picked: ColorBin[] = [ink];
  const add = (bin: ColorBin): void => {
    const key = (Math.round(bin.r) << 16) | (Math.round(bin.g) << 8) | Math.round(bin.b);
    if (
      picked.some(
        (p) => ((Math.round(p.r) << 16) | (Math.round(p.g) << 8) | Math.round(p.b)) === key,
      )
    )
      return;
    picked.push(bin);
  };
  add(paper);

  // Fill the remaining slots with popular colours, spaced from what is picked.
  const byCount = [...bins].sort((a, b) => b.count - a.count);
  let minDist = 0.14;
  let guard = 0;
  while (picked.length < count && guard < 16) {
    guard += 1;
    const minSq = minDist * minDist;
    for (const bin of byCount) {
      if (picked.length >= count) break;
      const spaced = picked.every((p) => {
        const dr = (bin.r - p.r) / 255;
        const dg = (bin.g - p.g) / 255;
        const db = (bin.b - p.b) / 255;
        return 0.2126 * dr * dr + 0.7152 * dg * dg + 0.0722 * db * db >= minSq;
      });
      if (spaced) add(bin);
    }
    minDist /= 2;
  }
  return picked.map((bin) => [Math.round(bin.r), Math.round(bin.g), Math.round(bin.b)]);
}

// Extracts up to `requested` representative colours from an RGB raster.
// Deduplicated, sorted dark -> light, and never fewer than two entries so the
// quantiser always has somewhere to push error.
export function adaptivePalette(
  rgb: ArrayLike<number>,
  pixelCount: number,
  requested: number,
): Uint8Array {
  const count = Math.min(MAX_PALETTE_COLORS, Math.max(2, Math.floor(requested)));
  const bins = buildColorHistogram(rgb, pixelCount);
  // Small palettes are screens, not posterisations: keep the exact dominant
  // inks. Larger palettes use box means so gradients stay evenly sampled.
  const colors = count <= 4 ? screenPalette(bins, count) : medianCutPalette(bins, count);

  const unique: [number, number, number][] = [];
  const seen = new Set<number>();
  for (const [rawR, rawG, rawB] of colors) {
    const r = clampByte(rawR as number);
    const g = clampByte(rawG as number);
    const b = clampByte(rawB as number);
    const key = (r << 16) | (g << 8) | b;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push([r, g, b]);
  }
  if (unique.length === 0) {
    unique.push([0, 0, 0], [255, 255, 255]);
  } else if (unique.length === 1) {
    // A flat source still needs two inks for error diffusion to live on.
    const [r, g, b] = unique[0] as [number, number, number];
    unique.push(0.2126 * r + 0.7152 * g + 0.0722 * b > 127 ? [0, 0, 0] : [255, 255, 255]);
  }
  unique.sort(
    (a, b) =>
      0.2126 * a[0] +
      0.7152 * a[1] +
      0.0722 * a[2] -
      (0.2126 * b[0] + 0.7152 * b[1] + 0.0722 * b[2]),
  );

  const out = new Uint8Array(unique.length * 3);
  unique.forEach(([r, g, b], index) => {
    out[index * 3] = r;
    out[index * 3 + 1] = g;
    out[index * 3 + 2] = b;
  });
  return out;
}

// Nearest-colour lookup table over the 32³ colour cube. Distance is
// Rec.709-weighted so the pick matches perception, and the table turns the
// per-pixel palette search into one array read.
export function nearestColorLut(palette: Uint8Array): Uint8Array {
  const count = Math.floor(palette.length / 3);
  const lut = new Uint8Array(HIST_SIZE);
  for (let key = 0; key < HIST_SIZE; key += 1) {
    const b = (key & HIST_MASK) * 8 + 4;
    const g = ((key >> HIST_BITS) & HIST_MASK) * 8 + 4;
    const r = ((key >> (HIST_BITS * 2)) & HIST_MASK) * 8 + 4;
    let best = 0;
    let bestDist = Infinity;
    for (let p = 0; p < count; p += 1) {
      const dr = r - (palette[p * 3] as number);
      const dg = g - (palette[p * 3 + 1] as number);
      const db = b - (palette[p * 3 + 2] as number);
      const dist = 0.2126 * dr * dr + 0.7152 * dg * dg + 0.0722 * db * db;
      if (dist < bestDist) {
        bestDist = dist;
        best = p;
      }
    }
    lut[key] = best;
  }
  return lut;
}

// Median distance between neighbouring palette entries, in 8-bit colour units.
// It is the natural amplitude of the ordered-dither threshold offset: tight
// palettes (many colours) get a subtle screen, coarse ones a strong one.
export function paletteStep(palette: Uint8Array): number {
  const count = Math.floor(palette.length / 3);
  if (count < 2) return 64;
  const nearest: number[] = [];
  for (let i = 0; i < count; i += 1) {
    let best = Infinity;
    for (let j = 0; j < count; j += 1) {
      if (i === j) continue;
      const dr = (palette[i * 3] as number) - (palette[j * 3] as number);
      const dg = (palette[i * 3 + 1] as number) - (palette[j * 3 + 1] as number);
      const db = (palette[i * 3 + 2] as number) - (palette[j * 3 + 2] as number);
      const dist = Math.sqrt(0.2126 * dr * dr + 0.7152 * dg * dg + 0.0722 * db * db);
      if (dist < best) best = dist;
    }
    nearest.push(best);
  }
  nearest.sort((a, b) => a - b);
  const median = nearest[nearest.length >> 1] as number;
  return Math.max(6, Math.min(96, median));
}

// ---------------------------------------------------------------------------
// Edge pre-pass
// ---------------------------------------------------------------------------

// Sobel on the sampled grid (not the source pixels): edges darken by half the
// normalised magnitude so outlines print denser. Flat areas (magnitude 0) stay
// byte-identical to 'off'.
export function applySobel(
  lums: Float32Array,
  width: number,
  height: number,
  onRow?: () => void,
): Float32Array {
  const sample = (x: number, y: number): number =>
    lums[
      (y < 0 ? 0 : y >= height ? height - 1 : y) * width + (x < 0 ? 0 : x >= width ? width - 1 : x)
    ] as number;
  const out = new Float32Array(lums.length);
  for (let cy = 0; cy < height; cy += 1) {
    for (let cx = 0; cx < width; cx += 1) {
      const gx =
        sample(cx + 1, cy - 1) +
        2 * sample(cx + 1, cy) +
        sample(cx + 1, cy + 1) -
        sample(cx - 1, cy - 1) -
        2 * sample(cx - 1, cy) -
        sample(cx - 1, cy + 1);
      const gy =
        sample(cx - 1, cy + 1) +
        2 * sample(cx, cy + 1) +
        sample(cx + 1, cy + 1) -
        sample(cx - 1, cy - 1) -
        2 * sample(cx, cy - 1) -
        sample(cx + 1, cy - 1);
      const mag = Math.sqrt(gx * gx + gy * gy) / 4;
      out[cy * width + cx] = clamp01((lums[cy * width + cx] as number) - 0.5 * mag);
    }
    onRow?.();
  }
  return out;
}

// Colour variant of the edge pre-pass: the same Sobel magnitude darkens all
// three channels in place, so outlines stay dense in the colour raster too.
// Three luminance rows are computed on the fly instead of a full grid, which
// keeps the colour path's peak memory at the RGB raster only.
export function applySobelToRgb(
  rgb: Uint8ClampedArray,
  width: number,
  height: number,
  onRow?: () => void,
): void {
  const rows = [new Float32Array(width), new Float32Array(width), new Float32Array(width)];
  const computeRow = (sourceY: number, target: Float32Array): void => {
    const y = sourceY < 0 ? 0 : sourceY >= height ? height - 1 : sourceY;
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 3;
      target[x] = linearToPerceptual(
        (LIN_R[rgb[o] as number] as number) +
          (LIN_G[rgb[o + 1] as number] as number) +
          (LIN_B[rgb[o + 2] as number] as number),
      );
    }
  };
  computeRow(-1, rows[0] as Float32Array);
  computeRow(0, rows[1] as Float32Array);
  computeRow(1, rows[2] as Float32Array);
  for (let y = 0; y < height; y += 1) {
    const up = rows[0] as Float32Array;
    const mid = rows[1] as Float32Array;
    const down = rows[2] as Float32Array;
    for (let x = 0; x < width; x += 1) {
      const xl = x < 1 ? 0 : x - 1;
      const xr = x >= width - 1 ? width - 1 : x + 1;
      const gx =
        (down[xr] as number) +
        2 * (mid[xr] as number) +
        (up[xr] as number) -
        (down[xl] as number) -
        2 * (mid[xl] as number) -
        (up[xl] as number);
      const gy =
        (up[xl] as number) +
        2 * (up[x] as number) +
        (up[xr] as number) -
        (down[xl] as number) -
        2 * (down[x] as number) -
        (down[xr] as number);
      const mag = Math.sqrt(gx * gx + gy * gy) / 4;
      const factor = 1 - 0.5 * clamp01(mag);
      const o = (y * width + x) * 3;
      rgb[o] = (rgb[o] as number) * factor;
      rgb[o + 1] = (rgb[o + 1] as number) * factor;
      rgb[o + 2] = (rgb[o + 2] as number) * factor;
    }
    onRow?.();
    rows[0].set(rows[1] as Float32Array);
    rows[1].set(rows[2] as Float32Array);
    computeRow(y + 2, rows[2] as Float32Array);
  }
}

// ---------------------------------------------------------------------------
// Ordered matrices
// ---------------------------------------------------------------------------

// Recursive Bayer construction: M(2n) = [[4M, 4M+2], [4M+3, 4M+1]]. Output is
// row-major thresholds in (0, 1) - the +0.5 centring makes the matrix mean
// exactly 0.5, which is what keeps N-level output tone-correct.
export function bayerThresholds(size: 4 | 8): Float32Array {
  let m: number[][] = [[0]];
  let s = 1;
  while (s < size) {
    const next: number[][] = [];
    for (let y = 0; y < s * 2; y += 1) next.push(new Array<number>(s * 2).fill(0));
    for (let y = 0; y < s; y += 1) {
      for (let x = 0; x < s; x += 1) {
        const v = (m[y] as number[])[x] as number;
        (next[y] as number[])[x] = 4 * v;
        (next[y] as number[])[x + s] = 4 * v + 2;
        (next[y + s] as number[])[x] = 4 * v + 3;
        (next[y + s] as number[])[x + s] = 4 * v + 1;
      }
    }
    m = next;
    s *= 2;
  }
  const total = size * size;
  const out = new Float32Array(total);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      out[y * size + x] = ((m[y] as number[])[x] as number) / total + 0.5 / total;
    }
  }
  return out;
}

// 64×64 blue-noise rank mask (Ulichney void-and-cluster, Gaussian σ = 1.8,
// toroidal energy, incremental energy updates, generated offline and embedded
// as a constant). 4096 ranks give a 64px tiling period - four times the period
// of the previous 16×16 mask - so the pattern stays invisible on large rasters.
// Verified properties: a permutation of 0..4095; low/high radial spectral
// energy ratio ≈ 0.011 (white noise is ~1); uniform 2×2 blocks at a 50%
// threshold ≈ 0.024 vs 0.125 for white noise. Indices are ROW-MAJOR ranks.
export const BLUE_NOISE_64 = [
  2979, 1864, 3763, 865, 1403, 3520, 1011, 1292, 3065, 11, 3263, 1169, 2193, 909, 1905, 3805, 463,
  2163, 249, 1417, 2251, 2757, 1909, 622, 1304, 184, 4062, 1946, 3725, 1644, 282, 1866, 1001, 3243,
  2809, 3809, 1040, 1490, 3616, 574, 3299, 1131, 3704, 486, 2098, 2886, 3422, 1144, 245, 1623, 565,
  2265, 2539, 912, 2889, 2420, 1575, 337, 3291, 1829, 509, 3799, 1677, 1191, 3954, 690, 1614, 240,
  2649, 364, 1731, 2547, 3832, 1537, 2398, 3529, 2639, 1437, 3207, 1648, 2840, 719, 3929, 3440,
  1081, 392, 1604, 3360, 881, 2701, 3221, 330, 2541, 591, 3003, 3984, 1466, 649, 3478, 466, 3144,
  185, 2368, 1736, 86, 2262, 3037, 1284, 3936, 53, 2339, 3061, 2150, 872, 2905, 3187, 17, 3719,
  1462, 3413, 3833, 861, 2593, 1051, 1421, 2396, 3331, 204, 422, 1297, 3241, 2943, 4020, 2254, 3205,
  900, 2117, 405, 763, 3928, 252, 635, 3627, 20, 2320, 1266, 2609, 1828, 3129, 4011, 2442, 3684,
  2980, 1817, 1135, 750, 2228, 1325, 3389, 877, 2687, 2131, 1286, 1777, 1992, 4003, 1230, 2935,
  3828, 2558, 303, 1659, 925, 1846, 1389, 539, 3559, 4037, 1748, 1362, 3514, 1969, 442, 1187, 2208,
  3142, 2040, 3932, 152, 3008, 955, 2222, 3505, 2527, 2100, 1087, 1891, 720, 3676, 171, 2927, 3337,
  1805, 1029, 2954, 2023, 2536, 1109, 3720, 3300, 1556, 193, 832, 2083, 1188, 131, 2282, 3487, 1548,
  3846, 2849, 3631, 1988, 32, 2390, 3879, 242, 2567, 813, 2737, 671, 3450, 1404, 1942, 741, 3533,
  3176, 2483, 3852, 1056, 2603, 1925, 346, 2759, 619, 1023, 3103, 2703, 124, 611, 2827, 1596, 3570,
  738, 1924, 2765, 1431, 3723, 138, 562, 3439, 1474, 2416, 1216, 3998, 1375, 2705, 2286, 3441, 1689,
  3134, 852, 1916, 598, 2951, 3825, 2515, 511, 2895, 1410, 706, 415, 2062, 3122, 235, 1737, 502,
  3169, 1583, 2948, 3580, 1069, 3231, 3703, 2112, 327, 996, 2841, 4039, 2176, 2738, 363, 3366, 1562,
  108, 3273, 1214, 2241, 3897, 2466, 1683, 4040, 1872, 3689, 1307, 368, 2503, 3194, 4051, 1704,
  1005, 2880, 2345, 3903, 1685, 3069, 453, 2825, 1983, 548, 3562, 81, 1208, 421, 3849, 1413, 2726,
  375, 2123, 972, 3593, 1667, 3259, 3753, 2594, 3970, 973, 2407, 1254, 2670, 1019, 3744, 1346, 737,
  377, 2259, 1619, 2, 2461, 1688, 3334, 499, 1507, 143, 1265, 858, 2027, 2987, 711, 2402, 3677, 810,
  1522, 3381, 289, 769, 2319, 947, 3403, 1823, 2186, 1159, 6, 495, 2024, 3170, 824, 1282, 2692, 33,
  3603, 1054, 1637, 2550, 918, 3755, 1534, 2820, 2408, 157, 4001, 3528, 2380, 1445, 42, 2735, 1976,
  1045, 1741, 2944, 70, 3581, 691, 4035, 2114, 2323, 3442, 1857, 2787, 4052, 1396, 3049, 1150, 3922,
  2654, 2279, 3090, 3759, 1859, 3497, 482, 2672, 3781, 1669, 3077, 155, 2801, 2095, 2996, 1447,
  3222, 2570, 2916, 581, 3728, 1478, 2628, 3433, 694, 1779, 365, 3365, 2120, 884, 2226, 3202, 3875,
  203, 2242, 3166, 2055, 808, 3382, 2171, 1021, 1743, 3151, 3388, 1212, 4063, 648, 322, 2187, 3380,
  1489, 1910, 3262, 1630, 3001, 133, 557, 1165, 3306, 1995, 855, 3547, 427, 1867, 891, 3634, 632,
  1132, 2909, 2352, 3963, 1336, 2184, 1098, 514, 1959, 3551, 1175, 546, 3656, 66, 1083, 3972, 219,
  825, 3051, 2278, 3860, 1391, 2523, 3643, 2923, 1861, 4005, 2626, 678, 1774, 1405, 2988, 617, 4033,
  1810, 487, 3039, 1263, 662, 253, 1885, 815, 2326, 3494, 3112, 1321, 780, 2773, 474, 2531, 306,
  934, 2730, 3911, 2428, 205, 2592, 578, 2854, 2189, 3266, 1359, 223, 2060, 2542, 1601, 68, 991,
  1809, 241, 3373, 4077, 1408, 2599, 915, 3920, 2206, 1721, 1957, 1358, 2409, 3336, 1674, 279, 2795,
  1104, 3942, 148, 1030, 1481, 267, 1211, 3402, 370, 2746, 3486, 1173, 288, 2617, 3667, 1602, 2501,
  2862, 3778, 2634, 2999, 1569, 151, 2577, 3937, 2351, 3701, 1128, 3843, 1414, 3531, 1790, 3117,
  1495, 3749, 1017, 1778, 3837, 121, 2498, 2998, 1656, 3416, 3865, 775, 3281, 3019, 3628, 2756,
  2439, 830, 2908, 1789, 335, 2480, 2875, 3473, 400, 2709, 3791, 2069, 942, 3587, 533, 2173, 1621,
  2356, 3097, 645, 3695, 2457, 2018, 3812, 987, 1887, 2433, 1482, 950, 3195, 75, 3956, 2037, 1398,
  398, 2170, 3882, 1141, 1799, 583, 1645, 107, 3060, 2091, 2294, 615, 1206, 2031, 768, 2230, 3059,
  3447, 1573, 1195, 732, 4064, 459, 1043, 2708, 316, 1467, 1997, 664, 373, 1610, 3216, 35, 3709,
  3286, 1563, 682, 1197, 3091, 756, 1515, 2937, 1240, 1890, 3220, 2868, 3451, 462, 1958, 3284, 2821,
  1586, 848, 3075, 2269, 102, 3604, 3884, 2786, 2210, 567, 1136, 3265, 746, 3646, 977, 3296, 464,
  2931, 3594, 964, 1949, 3449, 814, 2863, 4013, 3244, 41, 3617, 480, 1318, 257, 2682, 2030, 3664,
  2336, 2822, 1798, 2195, 3567, 2462, 4009, 1201, 2252, 3830, 2080, 1062, 2304, 1280, 2001, 169,
  4025, 2247, 3618, 122, 559, 4078, 2655, 57, 1497, 843, 2611, 4079, 1258, 2237, 28, 3344, 445,
  1306, 2866, 1657, 771, 2009, 1329, 3517, 2362, 1732, 139, 2454, 1863, 1441, 2678, 2073, 2437,
  3186, 1250, 2652, 263, 1706, 455, 2386, 2686, 1651, 2928, 2471, 4004, 661, 3316, 981, 1452, 8,
  3232, 1312, 556, 3116, 948, 2867, 3412, 1352, 733, 3088, 563, 3902, 2650, 3364, 878, 2533, 1664,
  3213, 2148, 2375, 778, 3758, 1142, 3630, 183, 1760, 954, 550, 3899, 1815, 2635, 4089, 629, 3162,
  232, 3370, 388, 2939, 924, 3829, 3108, 2793, 3445, 265, 3775, 716, 182, 4065, 523, 1484, 3727,
  1066, 3479, 1401, 898, 3869, 1093, 1837, 3155, 2292, 332, 1886, 3038, 3598, 788, 3913, 1931, 164,
  1762, 443, 2561, 189, 1840, 2723, 3511, 355, 1765, 3005, 1448, 454, 1880, 1044, 3461, 1371, 340,
  1818, 2127, 3058, 2325, 1456, 2747, 3577, 2983, 1091, 1496, 3455, 2141, 2544, 1115, 1788, 2490,
  4066, 1928, 1512, 472, 1261, 796, 2261, 3076, 1323, 1624, 3369, 2273, 2974, 2036, 2504, 3052,
  1911, 372, 3307, 2099, 127, 854, 1378, 2744, 3957, 517, 1646, 2600, 1125, 2802, 2378, 3737, 1554,
  3605, 3002, 3994, 1491, 2395, 1129, 2199, 978, 3851, 2858, 3724, 277, 2571, 3845, 2975, 3327, 401,
  641, 3808, 3386, 285, 2077, 2463, 752, 1994, 298, 908, 3780, 3012, 3652, 1440, 29, 606, 2642,
  2138, 3584, 1701, 3987, 1039, 1918, 2834, 921, 1796, 12, 3943, 673, 231, 3636, 2272, 2784, 594,
  3788, 3543, 1608, 3377, 1182, 2432, 2068, 229, 3436, 1432, 3287, 781, 2152, 1024, 544, 2032, 867,
  106, 3171, 3596, 639, 0, 2353, 1202, 3107, 670, 1628, 980, 2488, 1256, 2851, 1913, 804, 3128,
  1345, 413, 3735, 3240, 2385, 1338, 1620, 504, 2264, 799, 2779, 3297, 3731, 1008, 350, 2917, 47,
  2589, 3526, 376, 3842, 2674, 798, 3219, 1295, 1739, 1110, 3996, 1530, 1270, 2529, 2958, 2200, 175,
  740, 2871, 3816, 949, 2257, 604, 4041, 65, 3173, 2435, 1227, 3367, 2881, 3732, 1660, 1317, 2749,
  2057, 3420, 1521, 1940, 2774, 90, 2015, 3981, 1519, 2622, 22, 1122, 1625, 3859, 2661, 1712, 74,
  3532, 2728, 3977, 140, 2016, 3481, 1082, 1740, 2298, 3177, 2449, 1956, 1499, 3153, 593, 2358,
  1172, 3624, 1434, 2107, 2852, 3414, 2604, 724, 307, 3196, 1800, 989, 535, 3895, 1764, 3184, 419,
  3670, 3046, 1723, 2026, 1298, 2704, 3905, 1816, 258, 2574, 501, 1947, 2482, 3930, 3211, 829, 492,
  4090, 3552, 2256, 767, 3485, 1768, 3277, 3923, 2413, 3471, 2215, 612, 1203, 3066, 1895, 572, 2936,
  1246, 2555, 3081, 3951, 1348, 197, 686, 3927, 1167, 3657, 782, 2132, 3288, 1576, 315, 2473, 530,
  3864, 135, 1982, 3013, 2389, 3472, 78, 2019, 3611, 2632, 2365, 1305, 1975, 1529, 2679, 292, 916,
  2952, 361, 1591, 3519, 938, 2229, 4067, 1161, 181, 1564, 367, 1770, 2664, 1057, 1415, 3185, 2899,
  312, 903, 2143, 582, 2947, 969, 178, 2828, 4080, 837, 2275, 1048, 1738, 3322, 697, 287, 1941, 846,
  2955, 1581, 3411, 506, 2546, 1332, 4022, 174, 1985, 2890, 3470, 1047, 2235, 1572, 953, 3679, 1690,
  860, 4081, 2814, 1139, 1546, 833, 3465, 19, 1072, 3318, 2486, 3541, 3807, 2287, 687, 3031, 1427,
  3279, 726, 3102, 3535, 958, 2981, 3690, 2160, 259, 2458, 543, 1177, 3770, 2367, 209, 1382, 1735,
  3665, 2035, 3347, 1475, 2535, 3642, 188, 3887, 2185, 3591, 1561, 2470, 3769, 2124, 2685, 1844,
  271, 2227, 2769, 1671, 3018, 928, 3729, 1742, 3147, 2700, 393, 3314, 1259, 477, 2147, 1397, 386,
  3319, 216, 3021, 4019, 2182, 566, 3918, 1213, 1807, 1406, 476, 2050, 3702, 114, 2753, 1750, 2122,
  595, 2584, 2289, 1223, 3295, 3868, 1722, 3620, 1903, 2676, 4038, 3426, 3115, 2566, 404, 1279, 692,
  1821, 354, 3199, 2808, 1370, 905, 2666, 411, 1123, 3354, 92, 3637, 940, 2990, 3794, 1035, 3437,
  461, 1277, 2393, 83, 663, 1379, 3947, 2459, 2911, 3838, 2727, 3124, 2250, 3730, 1912, 643, 2699,
  1673, 2900, 2321, 742, 93, 2805, 3428, 2580, 1007, 2419, 1234, 3803, 1472, 2838, 3894, 1836, 58,
  727, 2791, 976, 168, 3055, 1464, 366, 1060, 1954, 835, 3959, 3226, 2369, 3741, 1101, 1642, 2013,
  465, 3054, 1825, 4032, 2848, 605, 2318, 1241, 1511, 3236, 631, 24, 1878, 3866, 2667, 789, 4091,
  2044, 3578, 1845, 873, 36, 1929, 689, 1015, 2543, 1617, 1233, 2438, 3601, 1366, 380, 3674, 3101,
  1948, 3246, 868, 1649, 4021, 1894, 447, 3405, 208, 1121, 479, 3453, 1539, 3082, 2043, 1383, 3397,
  2191, 650, 1780, 3694, 2739, 56, 1599, 2865, 2086, 113, 2619, 3492, 640, 3806, 2387, 51, 3230,
  1424, 1752, 3100, 374, 4007, 2399, 2089, 1423, 2508, 3201, 2126, 1509, 3064, 1164, 2800, 328,
  2288, 3238, 1493, 3555, 179, 3946, 497, 3178, 966, 276, 3274, 2071, 1053, 1589, 2436, 3886, 291,
  1157, 3139, 679, 2957, 2216, 2472, 3179, 1986, 913, 2411, 4053, 575, 2616, 3757, 863, 2885, 2460,
  1314, 2172, 3466, 1162, 573, 3876, 3094, 785, 2240, 1470, 3357, 982, 1229, 2217, 736, 3826, 2620,
  2003, 776, 2790, 3393, 1137, 3647, 702, 233, 3515, 2316, 540, 3384, 1634, 1078, 3796, 2627, 1193,
  1839, 3398, 2076, 2861, 3814, 1849, 800, 2548, 3965, 206, 1349, 571, 2149, 2663, 3507, 48, 1594,
  3653, 783, 3941, 1376, 2946, 347, 3523, 1238, 99, 2350, 1587, 3302, 234, 3990, 525, 3028, 2513,
  1923, 943, 1368, 2785, 4042, 278, 2915, 2588, 3668, 1922, 3443, 177, 994, 3583, 1631, 142, 1838,
  2926, 353, 1679, 1012, 2869, 1806, 115, 2564, 3680, 627, 2941, 2105, 378, 3023, 1540, 759, 18,
  2308, 1503, 3011, 3423, 667, 2707, 3563, 2985, 1785, 3777, 2334, 1394, 2020, 1027, 2637, 424,
  1754, 3746, 2201, 2754, 1711, 1920, 3945, 469, 1106, 1973, 3181, 803, 1477, 3565, 326, 1697, 3619,
  439, 1180, 1756, 2045, 811, 1557, 323, 2752, 2343, 1319, 3255, 460, 3738, 904, 3982, 2263, 3130,
  3907, 1290, 3734, 927, 3114, 1937, 1361, 199, 2363, 4036, 926, 2698, 2422, 3496, 1124, 4054, 167,
  1219, 1746, 2260, 893, 3293, 1237, 428, 812, 2876, 3991, 3120, 158, 2151, 3339, 1171, 217, 841,
  3267, 1003, 2673, 3004, 3599, 2576, 1652, 2297, 150, 3844, 2732, 2344, 3183, 2139, 2499, 3260,
  134, 3948, 2984, 623, 3885, 1708, 2902, 2096, 2479, 1236, 2689, 576, 1388, 2575, 1980, 423, 2720,
  1468, 2194, 770, 3874, 3491, 1658, 541, 3256, 3712, 1393, 520, 1933, 2741, 2159, 503, 2887, 3811,
  1962, 101, 1545, 2524, 3368, 262, 1728, 1272, 3588, 2835, 580, 2563, 1580, 2914, 3686, 369, 2116,
  1485, 688, 1199, 3752, 2921, 2070, 1032, 3359, 1438, 39, 864, 3747, 536, 3508, 1071, 2404, 3182,
  1138, 391, 839, 4043, 3071, 1560, 3460, 2146, 3272, 43, 845, 3448, 2392, 4023, 275, 3301, 2517,
  1038, 2777, 1993, 1257, 224, 1761, 3070, 3625, 923, 3251, 3693, 1524, 300, 1117, 4028, 2776, 2125,
  1097, 3824, 647, 2421, 917, 1498, 1977, 4026, 3463, 642, 2283, 1313, 3893, 3350, 64, 2792, 922,
  3254, 1322, 452, 1854, 624, 3986, 2850, 1882, 1337, 2713, 1692, 2121, 1385, 3579, 1883, 3418, 128,
  654, 1898, 272, 1055, 3853, 1751, 2992, 1153, 1632, 634, 2856, 1269, 1877, 111, 3189, 696, 2271,
  3850, 2565, 731, 319, 2440, 1842, 1291, 2526, 3446, 2322, 3154, 577, 3662, 3068, 1893, 2690, 2214,
  3227, 3793, 34, 1089, 2429, 1831, 149, 3131, 887, 2417, 1851, 4068, 590, 244, 2489, 3916, 3014,
  2568, 1204, 1584, 3093, 2309, 675, 338, 3722, 1, 2595, 2258, 1458, 2736, 1130, 2423, 3629, 2819,
  524, 2514, 3678, 198, 3168, 2101, 3540, 457, 1565, 3030, 3955, 1508, 3431, 961, 2054, 3343, 1579,
  3938, 63, 651, 2976, 847, 414, 1618, 1835, 880, 26, 1460, 508, 3534, 329, 1793, 2938, 713, 3191,
  1416, 3783, 2706, 1661, 537, 3550, 1450, 1939, 3444, 1672, 2225, 774, 3558, 2075, 230, 3464, 974,
  4055, 3248, 2837, 888, 3050, 510, 3764, 3283, 2166, 3915, 816, 1654, 2034, 1252, 2277, 728, 1860,
  3831, 965, 2296, 3773, 834, 2430, 489, 2681, 80, 2977, 1205, 2830, 1080, 2202, 3204, 3739, 2033,
  2658, 3912, 1299, 2451, 3434, 2845, 4056, 1209, 795, 2618, 1340, 2197, 3610, 420, 2047, 1042,
  2973, 310, 2233, 3127, 1108, 2697, 3672, 1505, 89, 3233, 1092, 3880, 430, 2545, 1513, 1999, 1231,
  1775, 3973, 1073, 1627, 345, 1343, 3146, 100, 3024, 3568, 308, 4069, 2831, 1377, 2591, 16, 3374,
  2718, 2079, 1166, 1791, 3658, 1411, 3989, 2315, 437, 3510, 2677, 1390, 1749, 144, 1036, 3539,
  2892, 248, 2168, 986, 1665, 3136, 2038, 3387, 3966, 280, 2748, 826, 2477, 3976, 3394, 1289, 2612,
  136, 2142, 672, 409, 2924, 963, 1802, 2768, 2268, 1747, 2967, 793, 176, 3502, 2349, 683, 2056,
  2509, 2904, 932, 1811, 2624, 1451, 666, 3253, 1578, 3427, 408, 1111, 2982, 1702, 610, 207, 3317,
  2894, 344, 2000, 620, 1681, 3772, 1902, 952, 339, 4057, 2379, 1520, 3285, 772, 1926, 3779, 2560,
  390, 2317, 95, 1558, 935, 3000, 1753, 3294, 1571, 15, 1875, 712, 3768, 899, 3863, 3329, 1294,
  4030, 2453, 314, 3774, 630, 1302, 3349, 2144, 3827, 2629, 387, 3164, 3659, 84, 3358, 4092, 538,
  3792, 2223, 1079, 2559, 919, 2085, 2377, 3939, 1504, 1965, 3696, 1363, 4070, 2253, 1014, 3522,
  3072, 866, 156, 2516, 3355, 717, 2781, 3111, 545, 2212, 360, 3062, 1154, 668, 3870, 2901, 3651,
  2496, 1247, 1991, 3818, 515, 1151, 3639, 2301, 2844, 1605, 2519, 1797, 2799, 2327, 1899, 3104,
  1395, 3401, 2623, 137, 3707, 1067, 554, 1567, 1326, 2775, 1700, 807, 1228, 2366, 1963, 238, 3324,
  2796, 1897, 87, 3133, 749, 3560, 286, 3225, 939, 2512, 3105, 722, 1549, 2630, 2391, 3258, 1333,
  2965, 1494, 3602, 1951, 1194, 3861, 2597, 1412, 3575, 1638, 3342, 1354, 1822, 765, 475, 3469, 186,
  2364, 1409, 2640, 3078, 1004, 434, 3252, 1392, 362, 1088, 110, 809, 3613, 2130, 730, 1592, 1927,
  3110, 2412, 2893, 3280, 1971, 3891, 324, 2179, 2688, 3512, 1639, 1170, 3622, 389, 3983, 1694,
  3762, 1334, 2751, 652, 2203, 2826, 429, 1729, 14, 3889, 1217, 301, 1795, 4015, 2084, 481, 2299,
  60, 1717, 857, 3685, 1862, 85, 2762, 2094, 202, 3203, 2207, 3921, 2778, 3174, 693, 3513, 2097,
  260, 4027, 1996, 3566, 628, 2972, 3950, 3361, 1650, 498, 1140, 3992, 2836, 946, 341, 1725, 4024,
  49, 896, 1127, 3417, 3092, 1444, 633, 2888, 895, 2450, 1367, 3034, 532, 2307, 1094, 2492, 1813,
  3499, 1148, 3836, 2046, 3408, 2755, 2156, 3716, 707, 984, 2725, 1156, 3910, 2997, 3333, 435, 2870,
  1052, 2311, 4044, 551, 1010, 2675, 1459, 1116, 1636, 970, 1871, 3909, 2864, 853, 1662, 1218, 2394,
  3751, 2028, 1510, 2610, 2213, 2949, 2491, 73, 3229, 2234, 3554, 1239, 700, 2281, 3673, 2534, 1834,
  512, 3971, 200, 3766, 3157, 2167, 704, 1543, 3483, 2022, 2963, 126, 4031, 1577, 191, 2374, 1324,
  842, 1858, 468, 2877, 3363, 105, 3632, 2443, 745, 1538, 2169, 2478, 1344, 3430, 723, 3032, 2505,
  3726, 3498, 283, 3053, 2067, 2590, 96, 1288, 560, 2280, 3383, 82, 3123, 2656, 227, 944, 3500, 317,
  3839, 1328, 1972, 3733, 638, 1461, 2693, 2052, 2817, 1536, 254, 2959, 2342, 1090, 2039, 2556,
  1757, 55, 3817, 2740, 243, 937, 3645, 570, 3193, 823, 2903, 3335, 518, 3035, 3585, 1070, 1439,
  2245, 1613, 1915, 3165, 304, 3527, 1006, 173, 3961, 2002, 313, 1535, 1274, 1873, 797, 2354, 4016,
  431, 3399, 3705, 1566, 3029, 2553, 3815, 1841, 764, 2243, 3292, 1293, 1855, 656, 3161, 1714, 997,
  2613, 403, 3309, 3898, 180, 3172, 3480, 1296, 859, 3711, 1609, 3242, 757, 1271, 3390, 1049, 1856,
  2532, 3282, 1443, 1896, 1235, 2614, 2102, 3765, 1532, 2554, 4045, 170, 2464, 2994, 3949, 448,
  1372, 2818, 1771, 3721, 2684, 3087, 1680, 3268, 3878, 2198, 46, 3247, 1696, 653, 2874, 889, 2196,
  3234, 1031, 451, 1380, 2810, 1074, 3985, 516, 3649, 2370, 2789, 856, 3538, 201, 2969, 1852, 2425,
  801, 1034, 1763, 406, 4082, 2129, 2668, 146, 3572, 410, 2833, 4046, 2372, 3119, 450, 3968, 2238,
  2782, 3872, 433, 1699, 250, 930, 2209, 699, 1715, 3210, 1243, 660, 2601, 1076, 3305, 2128, 840,
  528, 1226, 2337, 907, 490, 2646, 2945, 1168, 3671, 2011, 1369, 2468, 318, 1744, 4071, 2078, 3609,
  302, 1635, 1970, 2920, 1555, 52, 4058, 2137, 1435, 2306, 3967, 1145, 1593, 3715, 3009, 1968, 625,
  2414, 3325, 677, 1350, 3010, 2293, 1944, 1574, 311, 875, 1724, 1287, 761, 23, 2410, 1009, 3600,
  3158, 1210, 2772, 3375, 1955, 371, 3557, 2059, 3771, 79, 2373, 4029, 1502, 1930, 3468, 94, 2843,
  3561, 1065, 3797, 1550, 2582, 160, 3488, 3892, 1189, 2763, 38, 862, 2426, 3457, 3148, 154, 962,
  2551, 3079, 1119, 418, 2711, 3198, 762, 3409, 45, 2154, 2643, 3544, 1463, 1075, 2806, 1917, 1707,
  3924, 910, 1149, 3692, 2767, 2175, 3536, 2896, 3761, 1590, 3459, 2961, 1960, 2331, 3962, 50, 1355,
  3819, 1022, 2660, 879, 3406, 1655, 3048, 710, 255, 2913, 3847, 2520, 1433, 1819, 2053, 333, 597,
  3163, 992, 1794, 3095, 739, 2341, 3338, 2898, 1869, 579, 1215, 2314, 3890, 709, 1936, 3379, 1668,
  3687, 584, 2012, 1365, 2846, 534, 1181, 239, 3904, 3137, 40, 3750, 444, 2530, 3407, 88, 708, 1420,
  3312, 147, 596, 2088, 3175, 522, 1429, 348, 790, 1808, 3020, 552, 2383, 2906, 210, 1812, 2290,
  507, 1262, 2578, 3633, 2244, 1120, 616, 3303, 751, 3958, 2445, 3419, 2232, 2788, 395, 1449, 3683,
  1935, 1541, 1100, 3934, 1473, 2683, 3250, 2103, 1418, 3756, 264, 1276, 2502, 1784, 320, 3582,
  2274, 3997, 3270, 2481, 2104, 1607, 838, 3506, 1207, 2161, 2878, 3159, 2025, 2448, 3821, 1158,
  2651, 960, 1783, 2549, 1186, 3782, 2645, 3435, 1598, 3626, 2153, 1516, 4014, 3118, 1407, 2811,
  3919, 1002, 1745, 3145, 385, 1653, 2180, 3063, 129, 1331, 1709, 777, 4047, 2087, 2552, 602, 215,
  3800, 356, 3041, 792, 3691, 236, 3516, 555, 2760, 902, 2940, 3940, 1025, 3096, 2615, 931, 1686,
  779, 1300, 357, 2968, 2648, 2347, 657, 1531, 246, 4008, 1678, 493, 2960, 1850, 2324, 3638, 195,
  4072, 2224, 3257, 130, 1033, 2484, 735, 394, 3313, 1183, 802, 3706, 293, 1904, 3315, 30, 1347,
  2745, 4073, 3614, 968, 2665, 2925, 3714, 1184, 3, 3545, 2934, 1301, 3400, 2647, 2181, 2487, 471,
  1773, 2855, 1103, 1629, 2403, 3223, 2074, 190, 2313, 1501, 3742, 145, 2929, 1906, 3834, 3476,
  1772, 998, 3810, 3224, 1870, 2702, 1273, 3454, 1000, 305, 3952, 1356, 3276, 744, 2932, 1544, 614,
  2823, 2072, 1335, 3798, 2721, 1950, 69, 2528, 2133, 3477, 655, 2434, 2093, 3518, 817, 1892, 268,
  1547, 2284, 440, 1974, 3308, 1582, 2357, 892, 2008, 3149, 990, 1616, 3574, 2017, 1315, 3126, 2205,
  61, 4000, 1843, 519, 3553, 3328, 703, 2042, 1386, 3209, 491, 2729, 681, 2211, 123, 1364, 336,
  3571, 897, 586, 2248, 2602, 3135, 822, 1622, 2764, 402, 2005, 1099, 3607, 1719, 3978, 251, 3160,
  1084, 1675, 3606, 2995, 485, 1559, 2724, 920, 3820, 2933, 478, 2587, 3372, 1248, 3925, 3167, 658,
  2562, 1064, 3877, 500, 1691, 3979, 684, 9, 3235, 4083, 894, 3740, 2521, 3371, 755, 1454, 2659,
  1200, 1695, 2857, 379, 4034, 2239, 1077, 3663, 1476, 3330, 3042, 4074, 2007, 2381, 2918, 3896,
  1487, 3666, 1981, 125, 3542, 2183, 1264, 3854, 3109, 2384, 436, 849, 2919, 2218, 3421, 636, 2335,
  1311, 3935, 1105, 3228, 1720, 237, 1486, 2328, 1063, 3006, 2049, 163, 876, 1803, 2816, 273, 3040,
  3475, 166, 2761, 2406, 1155, 1430, 2691, 309, 1726, 1278, 383, 2897, 3682, 929, 116, 3855, 2446,
  983, 3424, 2569, 10, 1978, 2452, 426, 1114, 2581, 1643, 505, 3150, 7, 1766, 1095, 2872, 2444, 626,
  3346, 2538, 44, 933, 1881, 3501, 2573, 1436, 1814, 162, 4048, 890, 2815, 1884, 104, 2267, 3047,
  1198, 3980, 1848, 3718, 569, 2441, 3452, 3786, 1500, 3640, 2136, 1399, 1826, 1224, 2158, 2989,
  3462, 1874, 2338, 621, 2115, 3493, 1041, 1932, 3156, 2360, 2110, 3086, 1330, 1853, 599, 1611,
  3099, 1310, 3944, 1787, 2832, 698, 3644, 1253, 967, 2111, 3391, 352, 1381, 4084, 993, 1713, 3699,
  1471, 2750, 295, 3275, 1179, 3871, 473, 2465, 3106, 1615, 384, 3345, 3795, 851, 3623, 2625, 695,
  3290, 72, 1419, 1716, 2712, 1190, 2346, 613, 3323, 820, 2511, 3840, 585, 3700, 247, 806, 3873,
  3033, 117, 3953, 2606, 1528, 589, 4093, 438, 2731, 3635, 294, 3789, 2879, 743, 3521, 321, 883,
  3754, 2295, 153, 3289, 2680, 2455, 3710, 753, 2312, 3188, 226, 1945, 2953, 547, 3993, 2276, 1666,
  674, 3015, 2081, 959, 3556, 2671, 2113, 1357, 2540, 553, 1998, 349, 2204, 2803, 869, 3141, 4010,
  945, 432, 2964, 13, 4094, 2695, 351, 3125, 1018, 1989, 1647, 2883, 1096, 1552, 513, 2794, 2249,
  211, 3304, 1776, 1086, 1588, 886, 3237, 2330, 2051, 1046, 2669, 3212, 2134, 1526, 3415, 1953,
  1428, 4006, 603, 1879, 3045, 1612, 3790, 2717, 1160, 827, 2106, 3132, 1316, 3641, 109, 2653, 3745,
  1469, 1196, 665, 3697, 270, 2912, 1551, 3396, 1687, 1283, 3564, 2494, 1952, 290, 2190, 3264, 1889,
  1641, 1061, 2014, 3530, 2302, 1453, 3332, 470, 2525, 3592, 3249, 1901, 956, 3698, 784, 1251, 2829,
  3525, 4, 1966, 2621, 1176, 192, 3848, 1705, 2400, 228, 2956, 999, 467, 3026, 1698, 187, 2804,
  1192, 396, 2092, 568, 3595, 3310, 2500, 407, 988, 1964, 2371, 871, 3353, 1876, 76, 3269, 1755,
  2415, 1134, 4049, 951, 3007, 3867, 213, 1600, 1174, 2853, 3586, 1327, 3857, 2405, 3080, 1285, 729,
  1734, 71, 4018, 2742, 2174, 721, 1351, 3084, 1710, 3432, 2485, 2029, 3760, 2219, 3044, 754, 3933,
  1514, 3320, 483, 1373, 680, 4075, 1221, 2719, 3802, 794, 2164, 1320, 3901, 882, 3425, 2579, 1442,
  1767, 103, 3835, 1533, 3484, 2873, 4076, 1585, 343, 2813, 2340, 2986, 3931, 760, 3208, 2255, 59,
  2662, 669, 2109, 3326, 3767, 819, 601, 2585, 165, 885, 3669, 281, 2797, 3787, 2418, 936, 1245,
  194, 3801, 2431, 4050, 31, 1465, 2962, 342, 659, 1341, 2497, 3438, 526, 2910, 2188, 3589, 3056,
  1919, 3503, 1804, 25, 2333, 3597, 2608, 3239, 3537, 2246, 21, 3121, 4017, 1222, 2355, 2798, 1865,
  758, 218, 3206, 1118, 592, 3813, 2157, 1013, 212, 1446, 1921, 494, 3612, 1830, 2427, 1028, 456,
  3057, 2305, 1801, 1525, 3362, 2722, 2178, 1553, 3410, 549, 2971, 3180, 1781, 3356, 1979, 382,
  1146, 2716, 600, 3862, 1058, 1633, 3995, 172, 1900, 1244, 1727, 77, 2469, 821, 2807, 381, 2510,
  3340, 1595, 1050, 274, 564, 1527, 2507, 1934, 975, 2907, 644, 2155, 325, 3089, 1267, 2537, 2135,
  1786, 2598, 3546, 1281, 542, 3495, 2557, 3785, 2860, 1220, 3152, 1488, 3964, 2694, 1400, 261,
  4059, 2991, 416, 1232, 618, 4002, 1847, 1339, 2065, 331, 3717, 1506, 2930, 870, 2118, 2329, 3215,
  1833, 3378, 2291, 2783, 3192, 941, 3688, 2696, 4012, 1133, 2041, 3856, 971, 1309, 607, 3883, 2006,
  3140, 1827, 1143, 449, 3648, 1670, 269, 3352, 3573, 1037, 3917, 484, 3621, 1402, 3881, 818, 3098,
  1570, 1987, 2780, 1676, 850, 2145, 299, 734, 3456, 97, 1938, 3549, 1147, 2495, 2064, 3504, 1907,
  3143, 2447, 112, 2633, 836, 2270, 1126, 588, 2572, 3458, 1268, 3660, 220, 831, 2638, 297, 2061,
  496, 1483, 2332, 587, 3113, 1457, 284, 1640, 3245, 2966, 2221, 1426, 2847, 766, 4085, 2993, 2734,
  3841, 1387, 2397, 786, 2586, 1603, 1984, 3271, 2310, 132, 2942, 425, 2376, 54, 4086, 3190, 359,
  1353, 3311, 3858, 1718, 2236, 2839, 558, 1663, 3278, 685, 5, 1020, 3804, 791, 2891, 1163, 3261,
  3888, 3509, 2771, 118, 3960, 1626, 399, 3016, 2004, 1384, 3569, 1185, 2950, 3822, 3474, 221, 2082,
  3348, 718, 3748, 2605, 2090, 98, 3608, 2644, 214, 3489, 2348, 2108, 159, 705, 3214, 2048, 3969,
  1308, 2978, 608, 2710, 901, 1733, 3429, 1102, 2063, 3351, 715, 1059, 2231, 3654, 2631, 1085, 3017,
  1303, 2522, 3743, 874, 2177, 3906, 2824, 1422, 2359, 1682, 296, 3675, 1523, 458, 1730, 3083, 1908,
  2382, 701, 2758, 3900, 1693, 2474, 4060, 748, 1568, 1824, 1068, 2506, 2882, 979, 1820, 2300, 3482,
  561, 844, 3988, 1152, 488, 1684, 1242, 914, 3404, 1769, 1113, 2812, 67, 1832, 3776, 222, 1492,
  4087, 1255, 2641, 3713, 2859, 1342, 1792, 2475, 2970, 120, 637, 2010, 225, 4095, 985, 3197, 161,
  3027, 1542, 2607, 3576, 446, 3341, 2220, 957, 1990, 2476, 773, 1374, 1026, 3708, 3200, 906, 62,
  1107, 521, 3138, 119, 2361, 3298, 676, 3975, 1360, 3650, 141, 2766, 1225, 1518, 3085, 1759, 1967,
  2493, 3217, 3784, 1479, 2596, 412, 3615, 3073, 531, 2303, 828, 3467, 2119, 3067, 527, 1914, 787,
  256, 3914, 397, 3490, 1425, 3974, 1597, 2401, 3524, 417, 1758, 1961, 2388, 1260, 358, 1868, 725,
  3074, 1275, 3926, 2715, 3025, 37, 4088, 3392, 266, 2066, 1480, 2285, 2583, 3395, 2165, 2842, 1943,
  3736, 441, 2733, 2021, 1703, 529, 3022, 4061, 334, 2467, 3385, 995, 2922, 3661, 747, 27, 3036,
  3908, 2162, 2424, 1517, 1016, 3321, 2770, 1178, 2456, 3655, 91, 2266, 1606, 2518, 3043, 2140, 911,
  2743, 1888, 805, 3218, 2657, 1455, 714, 3681, 2714, 3823, 3376, 1112, 3999, 2058, 196, 1782, 646,
  3590, 1249, 2192, 2884, 2636, 609, 3548,
] as const;

export const BLUE_NOISE_SIZE = 64;

const BAYER_4 = bayerThresholds(4);
const BAYER_8 = bayerThresholds(8);
const BLUE_NOISE = Float32Array.from(BLUE_NOISE_64, (v) => (v + 0.5) / BLUE_NOISE_SIZE ** 2);

interface OrderedMask {
  size: number;
  values: Float32Array;
}

const ORDERED_MASKS: Record<'bayer4' | 'bayer8' | 'bluenoise', OrderedMask> = {
  bayer4: { size: 4, values: BAYER_4 },
  bayer8: { size: 8, values: BAYER_8 },
  bluenoise: { size: BLUE_NOISE_SIZE, values: BLUE_NOISE },
};

// ---------------------------------------------------------------------------
// Diffusion kernels
// ---------------------------------------------------------------------------

export interface KernelTap {
  dx: number;
  dy: number;
  weight: number;
}

export interface DiffusionKernel {
  divisor: number;
  taps: readonly KernelTap[];
}

// Standard kernels, expressed for a left-to-right scan. Serpentine scanning
// mirrors dx on right-to-left rows, which also flips the dy = 0 tap for us.
// Wider kernels (sierra, burkes, jjn) trade speed for smoother tone and less
// structured grain, which is what large rasters need.
export const DIFFUSION_KERNELS: Record<
  'floyd' | 'atkinson' | 'stucki' | 'sierra' | 'burkes' | 'jjn',
  DiffusionKernel
> = {
  floyd: {
    divisor: 16,
    taps: [
      { dx: 1, dy: 0, weight: 7 },
      { dx: -1, dy: 1, weight: 3 },
      { dx: 0, dy: 1, weight: 5 },
      { dx: 1, dy: 1, weight: 1 },
    ],
  },
  atkinson: {
    divisor: 8,
    taps: [
      { dx: 1, dy: 0, weight: 1 },
      { dx: 2, dy: 0, weight: 1 },
      { dx: -1, dy: 1, weight: 1 },
      { dx: 0, dy: 1, weight: 1 },
      { dx: 1, dy: 1, weight: 1 },
      { dx: 0, dy: 2, weight: 1 },
    ],
  },
  stucki: {
    divisor: 42,
    taps: [
      { dx: 1, dy: 0, weight: 8 },
      { dx: 2, dy: 0, weight: 4 },
      { dx: -2, dy: 1, weight: 2 },
      { dx: -1, dy: 1, weight: 4 },
      { dx: 0, dy: 1, weight: 8 },
      { dx: 1, dy: 1, weight: 4 },
      { dx: 2, dy: 1, weight: 2 },
      { dx: -2, dy: 2, weight: 1 },
      { dx: -1, dy: 2, weight: 2 },
      { dx: 0, dy: 2, weight: 4 },
      { dx: 1, dy: 2, weight: 2 },
      { dx: 2, dy: 2, weight: 1 },
    ],
  },
  // Sierra-3 (1989): wider than Stucki's first row, narrower in depth.
  sierra: {
    divisor: 32,
    taps: [
      { dx: 1, dy: 0, weight: 5 },
      { dx: 2, dy: 0, weight: 3 },
      { dx: -2, dy: 1, weight: 2 },
      { dx: -1, dy: 1, weight: 4 },
      { dx: 0, dy: 1, weight: 5 },
      { dx: 1, dy: 1, weight: 4 },
      { dx: 2, dy: 1, weight: 2 },
      { dx: -1, dy: 2, weight: 2 },
      { dx: 0, dy: 2, weight: 3 },
      { dx: 1, dy: 2, weight: 2 },
    ],
  },
  // Burkes (1988): Stucki's first row without the third-row tail.
  burkes: {
    divisor: 32,
    taps: [
      { dx: 1, dy: 0, weight: 8 },
      { dx: 2, dy: 0, weight: 4 },
      { dx: -2, dy: 1, weight: 2 },
      { dx: -1, dy: 1, weight: 4 },
      { dx: 0, dy: 1, weight: 8 },
      { dx: 1, dy: 1, weight: 4 },
      { dx: 2, dy: 1, weight: 2 },
    ],
  },
  // Jarvis-Judice-Ninke (1976): the widest classic kernel.
  jjn: {
    divisor: 48,
    taps: [
      { dx: 1, dy: 0, weight: 7 },
      { dx: 2, dy: 0, weight: 5 },
      { dx: -2, dy: 1, weight: 3 },
      { dx: -1, dy: 1, weight: 5 },
      { dx: 0, dy: 1, weight: 7 },
      { dx: 1, dy: 1, weight: 5 },
      { dx: 2, dy: 1, weight: 3 },
      { dx: -2, dy: 2, weight: 1 },
      { dx: -1, dy: 2, weight: 3 },
      { dx: 0, dy: 2, weight: 5 },
      { dx: 1, dy: 2, weight: 3 },
      { dx: 2, dy: 2, weight: 1 },
    ],
  },
};

// ---------------------------------------------------------------------------
// Quantisation
// ---------------------------------------------------------------------------

function clampIndex(idx: number, levels: number): number {
  return idx < 0 ? 0 : idx > levels - 1 ? levels - 1 : idx;
}

function isDiffusion(
  algorithm: DitherAlgorithm,
): algorithm is 'floyd' | 'atkinson' | 'stucki' | 'sierra' | 'burkes' | 'jjn' {
  return (
    algorithm === 'floyd' ||
    algorithm === 'atkinson' ||
    algorithm === 'stucki' ||
    algorithm === 'sierra' ||
    algorithm === 'burkes' ||
    algorithm === 'jjn'
  );
}

function isOrdered(algorithm: DitherAlgorithm): algorithm is 'bayer4' | 'bayer8' | 'bluenoise' {
  return algorithm === 'bayer4' || algorithm === 'bayer8' || algorithm === 'bluenoise';
}

// Error diffusion, serpentine. Each pixel snaps to the nearest of `levels`
// uniform steps; the residual is pushed to neighbours through the kernel
// (Atkinson deliberately drops 2/8 of it, which is why its highlights blow
// out and its look reads as "classic Mac").
function diffuse(
  lums: Float32Array,
  width: number,
  height: number,
  levels: number,
  kernel: DiffusionKernel,
  onRow?: () => void,
): Uint8Array {
  const work = Float32Array.from(lums);
  const out = new Uint8Array(width * height);
  const steps = levels - 1;
  const taps = kernel.taps;
  const divisor = kernel.divisor;
  for (let y = 0; y < height; y += 1) {
    // Serpentine: alternate the scan direction every row.
    const dir = (y & 1) === 0 ? 1 : -1;
    const startX = dir === 1 ? 0 : width - 1;
    for (let step = 0; step < width; step += 1) {
      const x = startX + step * dir;
      const i = y * width + x;
      const value = clamp01(work[i] as number);
      const idx = clampIndex(Math.round(value * steps), levels);
      out[i] = idx;
      const error = value - idx / steps;
      if (error === 0) continue;
      for (let t = 0; t < taps.length; t += 1) {
        const tap = taps[t] as KernelTap;
        const tx = x + tap.dx * dir;
        const ty = y + tap.dy;
        if (tx < 0 || tx >= width || ty >= height) continue;
        const ti = ty * width + tx;
        work[ti] = (work[ti] as number) + (error * tap.weight) / divisor;
      }
    }
    onRow?.();
  }
  return out;
}

// Ordered dithering: idx = floor(v × (levels−1) + mask), where the mask holds
// centred thresholds in (0, 1) tiled over the grid.
function ordered(
  lums: Float32Array,
  width: number,
  height: number,
  levels: number,
  mask: OrderedMask,
  onRow?: () => void,
): Uint8Array {
  const out = new Uint8Array(width * height);
  const steps = levels - 1;
  const size = mask.size;
  const values = mask.values;
  for (let y = 0; y < height; y += 1) {
    const maskRow = (y % size) * size;
    for (let x = 0; x < width; x += 1) {
      const threshold = values[maskRow + (x % size)] as number;
      out[y * width + x] = clampIndex(
        Math.floor(clamp01(lums[y * width + x] as number) * steps + threshold),
        levels,
      );
    }
    onRow?.();
  }
  return out;
}

// Plain nearest-level quantisation (no dither): hard edges, posterised tone.
function threshold(lums: Float32Array, width: number, height: number, levels: number): Uint8Array {
  const out = new Uint8Array(width * height);
  const steps = levels - 1;
  for (let i = 0; i < lums.length; i += 1) {
    out[i] = clampIndex(Math.round(clamp01(lums[i] as number) * steps), levels);
  }
  return out;
}

// Halftone screen: tone becomes dot AREA. Each 6x6 cell averages its
// luminance; darkness sets the disc radius (sqrt keeps ink coverage linear
// in tone), pixels inside the disc take the darkest index, outside the
// lightest. Radius reaches the half-diagonal at black so solid tone is
// solid ink. Binary ink/paper by design, like a newspaper screen.
export const HALFTONE_CELL_PX = 6;

function halftoneRadius(darkness: number): number {
  return Math.sqrt(Math.min(1, Math.max(0, darkness))) * 0.7071;
}

function halftone(
  lums: Float32Array,
  width: number,
  height: number,
  levels: number,
  onRow?: () => void,
): Uint8Array {
  const out = new Uint8Array(width * height);
  const last = levels - 1;
  const cell = HALFTONE_CELL_PX;
  for (let cy = 0; cy < height; cy += cell) {
    const cellH = Math.min(cell, height - cy);
    for (let cx = 0; cx < width; cx += cell) {
      const cellW = Math.min(cell, width - cx);
      let sum = 0;
      for (let y = cy; y < cy + cellH; y += 1) {
        const row = y * width;
        for (let x = cx; x < cx + cellW; x += 1) sum += clamp01(lums[row + x] as number);
      }
      const radius = halftoneRadius(1 - sum / (cellW * cellH));
      if (radius <= 0) {
        for (let y = cy; y < cy + cellH; y += 1)
          out.fill(last, y * width + cx, y * width + cx + cellW);
        continue;
      }
      for (let y = cy; y < cy + cellH; y += 1) {
        const dy = (y - cy + 0.5) / cellH - 0.5;
        const row = y * width;
        for (let x = cx; x < cx + cellW; x += 1) {
          const dx = (x - cx + 0.5) / cellW - 0.5;
          out[row + x] = Math.sqrt(dx * dx + dy * dy) < radius ? 0 : last;
        }
      }
    }
    for (let y = cy; y < Math.min(height, cy + cell); y += 1) onRow?.();
  }
  return out;
}

// Quantises an already-sampled luminance grid.
export function quantizeGrid(
  lums: Float32Array,
  width: number,
  height: number,
  levels: number,
  algorithm: DitherAlgorithm,
  onRow?: () => void,
): Uint8Array {
  if (isDiffusion(algorithm)) {
    return diffuse(lums, width, height, levels, DIFFUSION_KERNELS[algorithm], onRow);
  }
  if (isOrdered(algorithm)) {
    return ordered(lums, width, height, levels, ORDERED_MASKS[algorithm], onRow);
  }
  if (algorithm === 'halftone') {
    return halftone(lums, width, height, levels, onRow);
  }
  return threshold(lums, width, height, levels);
}

// ---------------------------------------------------------------------------
// Colour quantisation
// ---------------------------------------------------------------------------

// Vector error diffusion: each pixel snaps to its nearest palette colour and
// the full residual vector is pushed to neighbours through the kernel. The
// error lives in a 3-row ring (the widest kernel reaches two rows down), so
// memory stays bounded regardless of raster size; the accumulated value is
// clamped to the byte range before lookup, which is what keeps error from
// growing without limit around colours the palette cannot mix.
function diffuseColor(
  rgb: Uint8ClampedArray,
  width: number,
  height: number,
  palette: Uint8Array,
  lut: Uint8Array,
  kernel: DiffusionKernel,
  onRow?: () => void,
): Uint8Array {
  const out = new Uint8Array(width * height);
  const ring = new Float32Array(width * 3 * 3);
  const rowStride = width * 3;
  const taps = kernel.taps;
  const divisor = kernel.divisor;
  for (let y = 0; y < height; y += 1) {
    const dir = (y & 1) === 0 ? 1 : -1;
    const startX = dir === 1 ? 0 : width - 1;
    const slotBase = (y % 3) * rowStride;
    for (let step = 0; step < width; step += 1) {
      const x = startX + step * dir;
      const i = y * width + x;
      const src = i * 3;
      const err = slotBase + x * 3;
      const r = clampByte((rgb[src] as number) + (ring[err] as number));
      const g = clampByte((rgb[src + 1] as number) + (ring[err + 1] as number));
      const b = clampByte((rgb[src + 2] as number) + (ring[err + 2] as number));
      const idx = lut[
        (((r >> 3) & HIST_MASK) << (HIST_BITS * 2)) |
          (((g >> 3) & HIST_MASK) << HIST_BITS) |
          ((b >> 3) & HIST_MASK)
      ] as number;
      out[i] = idx;
      const er = r - (palette[idx * 3] as number);
      const eg = g - (palette[idx * 3 + 1] as number);
      const eb = b - (palette[idx * 3 + 2] as number);
      if (er === 0 && eg === 0 && eb === 0) continue;
      for (let t = 0; t < taps.length; t += 1) {
        const tap = taps[t] as KernelTap;
        const tx = x + tap.dx * dir;
        const ty = y + tap.dy;
        if (tx < 0 || tx >= width || ty >= height) continue;
        const target = (ty % 3) * rowStride + tx * 3;
        const f = tap.weight / divisor;
        ring[target] = (ring[target] as number) + er * f;
        ring[target + 1] = (ring[target + 1] as number) + eg * f;
        ring[target + 2] = (ring[target + 2] as number) + eb * f;
      }
    }
    // This slot is reused by row y + 3: clear it once the row is done.
    ring.fill(0, slotBase, slotBase + rowStride);
    onRow?.();
  }
  return out;
}

// Ordered dithering to an arbitrary palette, Photoshop's pattern-dither
// family (Thomas Knoll, expired patent): each input colour gets a "mixing
// plan" - a list of palette entries that average back to it - and the mask's
// threshold picks one entry from the plan. Mixing happens in linear light, so
// a dithered area keeps the source's brightness, and plans are built with the
// nearest-colour LUT, which keeps each step O(1). Plans are cached per 5-bit
// input colour (at most 32k × 64 bytes), so the cost is bounded independently
// of the raster size. This is what lets a two-ink palette render smooth,
// evenly screened gradients instead of only dithering near the midpoint.
function patternColor(
  rgb: Uint8ClampedArray,
  width: number,
  height: number,
  palette: Uint8Array,
  mask: OrderedMask,
  onRow?: () => void,
): Uint8Array {
  const count = Math.floor(palette.length / 3);
  // Threshold levels in the plan: the mask's own count for Bayer, capped at 64
  // because more steps add no visible gradation and cost plan time.
  const levels = Math.min(64, mask.size * mask.size);
  const linear = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    linear[i * 3] = SRGB_TO_LINEAR[palette[i * 3] as number] as number;
    linear[i * 3 + 1] = SRGB_TO_LINEAR[palette[i * 3 + 1] as number] as number;
    linear[i * 3 + 2] = SRGB_TO_LINEAR[palette[i * 3 + 2] as number] as number;
  }
  const lut = linearNearestLut(linear);
  const byLuma: number[] = Array.from({ length: count }, (_, i) => i).sort(
    (a, b) =>
      0.2126 * (linear[a * 3] as number) +
      0.7152 * (linear[a * 3 + 1] as number) +
      0.0722 * (linear[a * 3 + 2] as number) -
      (0.2126 * (linear[b * 3] as number) +
        0.7152 * (linear[b * 3 + 1] as number) +
        0.0722 * (linear[b * 3 + 2] as number)),
  );
  const counts = new Uint16Array(count);
  const plans = new Map<number, Uint8Array>();

  const planFor = (r: number, g: number, b: number): Uint8Array => {
    // Build from the actual input colour, not the 5-bit cell centre: a flat
    // pure-white area must stay pure white instead of gaining black specks from
    // the cell's slightly darker centre. The key only groups nearby colours.
    const tr = SRGB_TO_LINEAR[r] as number;
    const tg = SRGB_TO_LINEAR[g] as number;
    const tb = SRGB_TO_LINEAR[b] as number;
    counts.fill(0);
    let er = 0;
    let eg = 0;
    let eb = 0;
    for (let step = 0; step < levels; step += 1) {
      const qr = linearCell(tr + er);
      const qg = linearCell(tg + eg);
      const qb = linearCell(tb + eb);
      const idx = lut[(qr << (HIST_BITS * 2)) | (qg << HIST_BITS) | qb] as number;
      counts[idx] = (counts[idx] as number) + 1;
      er += tr - (linear[idx * 3] as number);
      eg += tg - (linear[idx * 3 + 1] as number);
      eb += tb - (linear[idx * 3 + 2] as number);
    }
    const plan = new Uint8Array(levels);
    let n = 0;
    for (const p of byLuma) {
      for (let c = counts[p] as number; c > 0; c -= 1) {
        plan[n] = p;
        n += 1;
      }
    }
    return plan;
  };

  const out = new Uint8Array(width * height);
  const size = mask.size;
  const values = mask.values;
  for (let y = 0; y < height; y += 1) {
    const maskRow = (y % size) * size;
    for (let x = 0; x < width; x += 1) {
      const src = (y * width + x) * 3;
      const r = rgb[src] as number;
      const g = rgb[src + 1] as number;
      const b = rgb[src + 2] as number;
      const key = ((r >> 3) << (HIST_BITS * 2)) | ((g >> 3) << HIST_BITS) | (b >> 3);
      let plan = plans.get(key);
      if (plan === undefined) {
        plan = planFor(r, g, b);
        plans.set(key, plan);
      }
      const threshold = values[maskRow + (x % size)] as number;
      const step = Math.min(levels - 1, (threshold * levels) | 0);
      out[y * width + x] = plan[step] as number;
    }
    onRow?.();
  }
  return out;
}

// Linear-light nearest-colour LUT over the same 32³ cells, used by the plan
// builder (squared distance in linear RGB, as Adobe's pattern dither does).
function linearNearestLut(linear: Float32Array): Uint8Array {
  const count = Math.floor(linear.length / 3);
  const lut = new Uint8Array(HIST_SIZE);
  for (let key = 0; key < HIST_SIZE; key += 1) {
    const b8 = ((key & HIST_MASK) << 3) | 4;
    const g8 = (((key >> HIST_BITS) & HIST_MASK) << 3) | 4;
    const r8 = (((key >> (HIST_BITS * 2)) & HIST_MASK) << 3) | 4;
    const r = SRGB_TO_LINEAR[r8] as number;
    const g = SRGB_TO_LINEAR[g8] as number;
    const b = SRGB_TO_LINEAR[b8] as number;
    let best = 0;
    let bestDist = Infinity;
    for (let p = 0; p < count; p += 1) {
      const dr = r - (linear[p * 3] as number);
      const dg = g - (linear[p * 3 + 1] as number);
      const db = b - (linear[p * 3 + 2] as number);
      const dist = dr * dr + dg * dg + db * db;
      if (dist < bestDist) {
        bestDist = dist;
        best = p;
      }
    }
    lut[key] = best;
  }
  return lut;
}

// Linear-light value -> 5-bit cell index (via the perceptual encode, so the
// cell grid matches the LUT's own grid).
function linearCell(value: number): number {
  const v = linearToPerceptual(value < 0 ? 0 : value > 1 ? 1 : value);
  return Math.min(HIST_MASK, (v * 255) >> 3);
}

// Plain nearest-colour quantisation (no dither): the posterised look.
function nearestColor(
  rgb: Uint8ClampedArray,
  width: number,
  height: number,
  lut: Uint8Array,
  onRow?: () => void,
): Uint8Array {
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const src = (y * width + x) * 3;
      const r = rgb[src] as number;
      const g = rgb[src + 1] as number;
      const b = rgb[src + 2] as number;
      out[y * width + x] = lut[
        (((r >> 3) & HIST_MASK) << (HIST_BITS * 2)) |
          (((g >> 3) & HIST_MASK) << HIST_BITS) |
          ((b >> 3) & HIST_MASK)
      ] as number;
    }
    onRow?.();
  }
  return out;
}

// Colour halftone: per cell, the average colour (nearest palette ink) forms
// the dot on the lightest palette entry as paper. Dot area follows the
// average's darkness, exactly as the luminance screen.
function halftoneColor(
  rgb: Uint8ClampedArray,
  width: number,
  height: number,
  palette: Uint8Array,
  lut: Uint8Array,
  onRow?: () => void,
): Uint8Array {
  const out = new Uint8Array(width * height);
  const count = palette.length / 3;
  let paper = 0;
  let paperLum = -1;
  let ink = 0;
  let inkLum = Infinity;
  for (let i = 0; i < count; i += 1) {
    const lum =
      0.2126 * (palette[i * 3] as number) +
      0.7152 * (palette[i * 3 + 1] as number) +
      0.0722 * (palette[i * 3 + 2] as number);
    if (lum > paperLum) {
      paperLum = lum;
      paper = i;
    }
    if (lum < inkLum) {
      inkLum = lum;
      ink = i;
    }
  }
  const cell = HALFTONE_CELL_PX;
  for (let cy = 0; cy < height; cy += cell) {
    const cellH = Math.min(cell, height - cy);
    for (let cx = 0; cx < width; cx += cell) {
      const cellW = Math.min(cell, width - cx);
      let r = 0,
        g = 0,
        b = 0;
      for (let y = cy; y < cy + cellH; y += 1) {
        const row = y * width * 3;
        for (let x = cx; x < cx + cellW; x += 1) {
          const s = row + x * 3;
          r += rgb[s] as number;
          g += rgb[s + 1] as number;
          b += rgb[s + 2] as number;
        }
      }
      const n = cellW * cellH;
      const ar = Math.round(r / n),
        ag = Math.round(g / n),
        ab = Math.round(b / n);
      const lum = (0.2126 * ar + 0.7152 * ag + 0.0722 * ab) / 255;
      const radius = halftoneRadius(1 - lum);
      // Nearest ink for the cell - unless that IS the paper, which would
      // erase the dot entirely on light tones against light palettes
      // (cream paper + orange cell). The darkest ink carries those dots.
      const nearest =
        radius <= 0
          ? paper
          : (lut[
              (((ar >> 3) & HIST_MASK) << (HIST_BITS * 2)) |
                (((ag >> 3) & HIST_MASK) << HIST_BITS) |
                ((ab >> 3) & HIST_MASK)
            ] as number);
      const dot = nearest === paper && count > 2 ? ink : nearest;
      for (let y = cy; y < cy + cellH; y += 1) {
        const dy = (y - cy + 0.5) / cellH - 0.5;
        const row = y * width;
        for (let x = cx; x < cx + cellW; x += 1) {
          const dx = (x - cx + 0.5) / cellW - 0.5;
          out[row + x] = Math.sqrt(dx * dx + dy * dy) < radius ? dot : paper;
        }
      }
    }
    for (let y = cy; y < Math.min(height, cy + cell); y += 1) onRow?.();
  }
  return out;
}

// Quantises an RGB raster against an arbitrary palette.
export function quantizeColorGrid(
  rgb: Uint8ClampedArray,
  width: number,
  height: number,
  palette: Uint8Array,
  algorithm: DitherAlgorithm,
  onRow?: () => void,
): Uint8Array {
  const lut = nearestColorLut(palette);
  if (isDiffusion(algorithm)) {
    return diffuseColor(rgb, width, height, palette, lut, DIFFUSION_KERNELS[algorithm], onRow);
  }
  if (isOrdered(algorithm)) {
    return patternColor(rgb, width, height, palette, ORDERED_MASKS[algorithm], onRow);
  }
  if (algorithm === 'halftone') {
    return halftoneColor(rgb, width, height, palette, lut, onRow);
  }
  return nearestColor(rgb, width, height, lut, onRow);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

// Samples + optionally edges + quantises. The grid is validated against the
// output budget before any allocation, and `levels` is floored to a 2..256
// window so a corrupt caller cannot produce out-of-range indices.
export function ditherFrame(pixels: PixelBuffer, options: DitherOptions): DitherFrame {
  const width = Math.max(1, Math.floor(options.width));
  const height = Math.max(1, Math.floor(options.height));
  assertOutputPixelBudget(width, height);
  const levels = Math.min(256, Math.max(2, Math.floor(options.levels)));
  const algorithm = isDitherAlgorithm(options.algorithm) ? options.algorithm : 'floyd';
  const edge: EdgeKind = isEdgeKind(options.edge) ? options.edge : 'off';

  const onProgress = options.onProgress;
  const totalUnits = height * (edge === 'sobel' ? 3 : 2);
  const progressStep = Math.max(1, Math.ceil(totalUnits / 40));
  let done = 0;
  let reported = 0;
  const report = (phase: ConvertProgress['phase']): void => {
    if (onProgress === undefined) return;
    done += 1;
    if (done === totalUnits || done - reported >= progressStep) {
      reported = done;
      onProgress({ phase, done, total: totalUnits });
    }
  };

  // Adaptive colour path: the palette is extracted from the raster, applied to
  // the edges (so outlines darken in colour too), and carried back with the
  // frame because preview and export must paint those exact bytes.
  const explicitPalette =
    options.paletteRgb !== undefined &&
    options.paletteRgb.length >= 6 &&
    options.paletteRgb.length % 3 === 0
      ? options.paletteRgb.subarray(0, Math.min(256, options.paletteRgb.length / 3) * 3)
      : undefined;
  if (options.colors !== undefined || explicitPalette !== undefined) {
    const rgb = sampleRgb(pixels, width, height);
    for (let y = 0; y < height; y += 1) report('sample');
    const palette =
      explicitPalette ?? adaptivePalette(rgb, width * height, options.colors as number);
    if (edge === 'sobel') applySobelToRgb(rgb, width, height, () => report('edge'));
    const indices = quantizeColorGrid(rgb, width, height, palette, algorithm, () =>
      report('quantize'),
    );
    return { width, height, levels: palette.length / 3, indices, palette };
  }

  let lums = sampleLuminance(pixels, width, height);
  for (let y = 0; y < height; y += 1) report('sample');
  if (edge === 'sobel') {
    lums = applySobel(lums, width, height, () => report('edge'));
  }
  const indices = quantizeGrid(lums, width, height, levels, algorithm, () => report('quantize'));
  return { width, height, levels, indices };
}
