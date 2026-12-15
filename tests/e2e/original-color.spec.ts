// The user-visible contract of the colour default: the raster keeps the
// source's own colours at the source's own dimensions, the ordered screen is
// the default texture, and the duotone look is one click away.

import { expect, test } from '@playwright/test';
import { COLOR_64, canvasStats, decodeIndexedPng, downloadPng, uploadPng } from './helpers';

function channels(color: string): [number, number, number] {
  return color.split(',').map(Number) as [number, number, number];
}

function chroma(color: string): number {
  const [r, g, b] = channels(color);
  return Math.max(r, g, b) - Math.min(r, g, b);
}

function luma(color: string): number {
  const [r, g, b] = channels(color);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test('the default keeps the image colors on an ordered screen at native size', async ({ page }) => {
  await page.goto('/');
  await uploadPng(page, COLOR_64);

  await expect(page.getByRole('radio', { name: /Original color/ })).toBeChecked();
  await expect(page.getByLabel(/Colors: /)).toHaveValue('8');
  await expect(page.getByLabel('Dithering algorithm')).toHaveValue('bayer8');

  // Adaptive palette: several inks, and the painted dot colours carry chroma
  // (the mono identity can only paint neutral inks).
  const stats = await canvasStats(page);
  const colors = Object.keys(stats.colors);
  expect(colors.length).toBeGreaterThan(4);
  expect(colors.some((color) => chroma(color) > 30)).toBe(true);
  // The skin band is warm: some ink has red > green > blue.
  expect(
    colors.some((color) => {
      const [r, g, b] = channels(color);
      return r > g + 15 && g > b + 10;
    }),
  ).toBe(true);

  // Native resolution on demand: the source is 64 px, so the Source preset
  // restores exactly the original dimensions.
  await page.getByRole('button', { name: 'Source 64' }).click();
  await expect(page.getByTestId('status')).toContainText('64 × 64 pixels');
  await expect.poll(async () => (await canvasStats(page)).cssWidth).toBe(64);

  // The indexed PNG exports the adaptive palette byte-exactly at 64×64.
  const painted = Object.keys((await canvasStats(page)).colors).map((color) =>
    color.split(',').map(Number),
  );
  const exported = await downloadPng(page);
  const png = decodeIndexedPng(exported.bytes);
  expect(png.width).toBe(64);
  expect(png.height).toBe(64);
  expect(png.colorType).toBe(3);
  for (const color of painted) expect(png.palette).toContainEqual(color);
  expect(png.indices.every((index) => index < png.palette.length)).toBe(true);

  // Duotone screen: two inks, one dark and one light, with the image's own hue.
  await page.getByRole('button', { name: 'Duotone screen' }).click();
  await expect(page.getByLabel(/Colors: /)).toHaveValue('2');
  await expect
    .poll(async () => Object.keys((await canvasStats(page)).colors).length)
    .toBeLessThanOrEqual(2);
  const duo = Object.keys((await canvasStats(page)).colors);
  expect(duo).toHaveLength(2);
  const sorted = [...duo].sort((a, b) => luma(a) - luma(b));
  expect(luma(sorted[0] as string)).toBeLessThan(110);
  expect(luma(sorted[1] as string)).toBeGreaterThan(150);
  expect(duo.some((color) => chroma(color) > 20)).toBe(true);

  // The stylized mono palette is still one click away and paints only its inks.
  await page.getByRole('radio', { name: /Mono/ }).check();
  await expect
    .poll(async () => Object.keys((await canvasStats(page)).colors).sort())
    .toEqual(['10,10,10', '242,240,235']);

  // Photo dither: the full-colour palette, one look away.
  await page.getByRole('button', { name: 'Photo dither' }).click();
  await expect(page.getByLabel(/Colors: /)).toHaveValue('32');
  await expect(page.getByLabel('Dithering algorithm')).toHaveValue('floyd');
  await expect
    .poll(async () => Object.keys((await canvasStats(page)).colors).length)
    .toBeGreaterThan(4);
});
