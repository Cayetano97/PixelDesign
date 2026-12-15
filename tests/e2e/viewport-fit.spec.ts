// Viewport fit: the dot count follows the stage on load and resize (never
// below the source's own width), the dot ceiling is 4096, and the contain-fit
// wrapper keeps the whole raster visible without scrolling.

import { expect, test } from '@playwright/test';
import { GRADIENT_32, canvasStats, uploadPng } from './helpers';

const CELL = 1;
const CHROME = 24;
const MAX_DOTS = 4096;

function fitCols(stageWidth: number, cell: number): number {
  return Math.min(MAX_DOTS, Math.max(40, Math.round((stageWidth - CHROME) / cell)));
}

async function stageWidth(page: import('@playwright/test').Page): Promise<number> {
  return page.getByRole('main').evaluate((el) => el.clientWidth);
}

test('auto-fits the dot count to the stage on upload and on resize', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/');
  await uploadPng(page, GRADIENT_32);

  const widthOnLoad = await stageWidth(page);
  const dotsOnLoad = fitCols(widthOnLoad, CELL);
  expect(dotsOnLoad).toBeGreaterThan(400);
  await expect.poll(async () => (await canvasStats(page)).cssWidth).toBe(dotsOnLoad * CELL);

  await page.setViewportSize({ width: 800, height: 900 });
  const widthAfter = await stageWidth(page);
  const dotsAfter = fitCols(widthAfter, CELL);
  expect(dotsAfter).toBeLessThan(dotsOnLoad);
  await expect
    .poll(async () => (await canvasStats(page)).cssWidth, { timeout: 15_000 })
    .toBe(dotsAfter * CELL);
});

test('a very wide stage saturates at the 4096-dot ceiling', async ({ page }) => {
  await page.setViewportSize({ width: 5000, height: 1080 });
  await page.goto('/');
  await uploadPng(page, GRADIENT_32);

  const stage = await stageWidth(page);
  expect(fitCols(stage, CELL)).toBe(MAX_DOTS);
  await expect(page.getByRole('spinbutton', { name: 'Exact width' })).toHaveValue('4096');
  await expect.poll(async () => (await canvasStats(page)).cssWidth).toBe(4096);
});

test('contain-fit keeps a large raster fully visible', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/');
  await uploadPng(page, GRADIENT_32);

  // 2000 dots at 8 screen px per dot = a 16000px document in a 1280px stage.
  await page.getByRole('spinbutton', { name: 'Exact width' }).fill('2000');
  await page.getByRole('spinbutton', { name: 'Exact width' }).press('Enter');
  await page.getByLabel(/Pixel size: /).fill('8');

  await expect(page.getByTestId('preview-fit')).toBeVisible({ timeout: 20_000 });
  // The fit wrapper resizes on the next animation frame after a repaint, so
  // poll the overflow instead of measuring once (a single read can race the
  // pre-fit layout under parallel load).
  await expect
    .poll(async () => {
      const overflow = await page.locator('.preview-scroll').evaluate((el) => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      return (
        overflow.scrollHeight <= overflow.clientHeight &&
        overflow.scrollWidth <= overflow.clientWidth
      );
    })
    .toBe(true);

  // Downscaled previews smooth (average) instead of dropping dots.
  const smoothing = await page
    .getByTestId('dither-canvas')
    .evaluate((el) => getComputedStyle(el).imageRendering);
  expect(smoothing).toBe('auto');
});
