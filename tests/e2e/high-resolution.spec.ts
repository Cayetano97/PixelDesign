// Maximum-quality path: the mono identity at a 2000-dot print raster must
// convert, stay inside the palette, keep the preview bounded, and export 1:1 -
// one dot per PNG pixel.

import { expect, test } from '@playwright/test';
import {
  GRADIENT_32,
  canvasStats,
  decodeIndexedPng,
  downloadPng,
  selectMono,
  uploadPng,
} from './helpers';

test('2000-dot raster converts, paints and exports at native resolution', async ({ page }) => {
  await page.goto('/');
  await uploadPng(page, GRADIENT_32);
  await selectMono(page);

  const started = Date.now();
  await page.getByRole('spinbutton', { name: 'Exact width' }).fill('2000');
  await page.getByRole('spinbutton', { name: 'Exact width' }).press('Enter');
  await expect(page.getByTestId('preview-pending')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId('status')).toContainText('2000 × 2000 pixels');
  const convertMs = Date.now() - started;

  const stats = await canvasStats(page);
  // The document is 2000 dots at 1:1, and the backing store respects the
  // 16 MP per-canvas budget while staying at least dot-for-dot.
  expect(stats.cssWidth).toBe(2000);
  expect(stats.width).toBeGreaterThanOrEqual(2000);
  expect(stats.width * stats.height).toBeLessThanOrEqual(16_000_000);
  // Still exactly two palette colours at 4M dots (no resampling in the raster).
  expect(Object.keys(stats.colors).sort()).toEqual(['10,10,10', '242,240,235']);
  const [ink, paper] = [stats.colors['10,10,10'] ?? 0, stats.colors['242,240,235'] ?? 0];
  expect(ink).toBeGreaterThan(1000);
  expect(paper).toBeGreaterThan(1000);

  const exported = await downloadPng(page);
  const png = decodeIndexedPng(exported.bytes);
  expect(png.width).toBe(2000);
  expect(png.height).toBe(2000);
  expect(png.bitDepth).toBe(1);
  expect(png.colorType).toBe(3);
  expect(new Set(png.indices).size).toBe(2);

  console.log(
    `[dither-measure] 2000x2000 dots convert~${convertMs}ms png=${exported.bytes.length}B`,
  );
});
