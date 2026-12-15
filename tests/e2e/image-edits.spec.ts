import { expect, test } from '@playwright/test';
import { GRADIENT_32, canvasStats, selectMono, uploadPng } from './helpers';

test('image edits feed the dither: invert flips ink, rotate swaps axes', async ({ page }) => {
  await page.goto('/');
  await uploadPng(page, GRADIENT_32);
  // Edits are asserted on the 1-bit identity, where "ink" is one exact byte.
  await selectMono(page);

  const firstDot = (): Promise<string> =>
    page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="dither-canvas"]') as HTMLCanvasElement;
      const data = canvas.getContext('2d')!.getImageData(0, 0, 1, 1).data;
      return `${data[0]},${data[1]},${data[2]}`;
    });
  const original = await canvasStats(page);
  const leftEdge = await firstDot();
  expect(leftEdge).toBe('10,10,10');

  await page.getByRole('button', { name: 'Image edits' }).click();

  // Invert: the dark left edge of the ramp becomes paper.
  await page.getByRole('checkbox', { name: 'Invert colors' }).check();
  await expect.poll(firstDot).not.toBe(leftEdge);
  const inverted = await canvasStats(page);
  expect(inverted.signature).not.toBe(original.signature);

  // Reset restores the exact original pattern (values only, no bytes kept).
  await page.getByRole('button', { name: 'Reset image edits' }).click();
  await expect.poll(async () => (await canvasStats(page)).signature).toBe(original.signature);
  await expect.poll(firstDot).toBe(leftEdge);

  // Rotate 90: a square source keeps its size, so rotate 90 on the ramp turns
  // vertical bands into horizontal ones - the left edge stops being dark.
  const beforeRotate = await canvasStats(page);
  await page.getByRole('radio', { name: 'Rotation 90°' }).check();
  await expect
    .poll(async () => (await canvasStats(page)).signature)
    .not.toBe(beforeRotate.signature);

  // Gamma is a tonal pre-pass: it changes the dithered balance.
  const beforeGamma = await canvasStats(page);
  await page.getByLabel(/Gamma: /).fill('2');
  await expect
    .poll(async () => (await canvasStats(page)).signature)
    .not.toBe(beforeGamma.signature);
  const darker = await canvasStats(page);
  expect((darker.colors['10,10,10'] ?? 0) > (beforeGamma.colors['10,10,10'] ?? 0)).toBe(true);
});
