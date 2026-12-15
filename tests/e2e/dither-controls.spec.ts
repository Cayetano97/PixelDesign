import { expect, test } from '@playwright/test';
import { GRADIENT_32, canvasStats, selectMono, uploadPng } from './helpers';

test('algorithm, palette, edge and size controls reshape the raster', async ({ page }) => {
  await page.goto('/');
  await uploadPng(page, GRADIENT_32);

  // Default identity: adaptive colour. A gray ramp resolves to several neutral
  // inks, so more than the two mono levels are painted.
  const initial = await canvasStats(page);
  expect(Object.keys(initial.colors).length).toBeGreaterThan(2);

  // Error diffusion -> ordered screen: a different pattern over the same tone.
  await page.getByLabel('Dithering algorithm').selectOption('atkinson');
  await expect.poll(async () => (await canvasStats(page)).signature).not.toBe(initial.signature);
  const atkinson = await canvasStats(page);
  expect(atkinson.signature).not.toBe(initial.signature);
  await expect(page.getByTestId('dither-canvas')).toHaveAttribute('aria-label', /Atkinson$/);

  // Bayer 8x8 is a third, visibly different screen.
  await page.getByLabel('Dithering algorithm').selectOption('bayer8');
  await expect.poll(async () => (await canvasStats(page)).signature).not.toBe(atkinson.signature);

  // Blue noise and threshold are distinct as well.
  const bayer = await canvasStats(page);
  await page.getByLabel('Dithering algorithm').selectOption('bluenoise');
  await expect.poll(async () => (await canvasStats(page)).signature).not.toBe(bayer.signature);

  // Palette: Game Boy adds two levels, so four exact greens appear.
  await page.getByRole('radio', { name: /Game Boy/ }).check();
  await expect.poll(async () => Object.keys((await canvasStats(page)).colors).length).toBe(4);
  const gameboy = await canvasStats(page);
  for (const color of ['15,56,15', '48,98,48', '139,172,15', '155,188,15']) {
    expect(gameboy.colors[color]).toBeGreaterThan(0);
  }
  await expect(page.getByTestId('dither-canvas')).toHaveAttribute('aria-label', /Dithered preview/);

  // Sobel edge ink darkens outlines: under error diffusion even a small
  // luminance shift changes which dots flip, so the pattern must change.
  await selectMono(page);
  await page.getByLabel('Dithering algorithm').selectOption('floyd');
  await page.waitForTimeout(400);
  const beforeEdge = await canvasStats(page);
  await page.getByLabel('Edges').selectOption('sobel');
  await expect.poll(async () => (await canvasStats(page)).signature).not.toBe(beforeEdge.signature);

  // Width and pixel size are visible in the intrinsic canvas size: width is
  // the dot count, pixel size the on-screen zoom (export is always 1:1).
  await page.getByRole('spinbutton', { name: 'Exact width' }).fill('640');
  await page.getByRole('spinbutton', { name: 'Exact width' }).press('Enter');
  await expect.poll(async () => (await canvasStats(page)).cssWidth).toBe(640);
  await page.getByLabel(/Pixel size: /).fill('8');
  await expect.poll(async () => (await canvasStats(page)).cssWidth).toBe(640 * 8);

  // Presets commit a high-resolution width in one click.
  await page.getByRole('button', { name: '1600', exact: true }).click();
  await expect.poll(async () => (await canvasStats(page)).cssWidth).toBe(1600 * 8);
});
