import { expect, test } from '@playwright/test';
import { GRADIENT_32, canvasStats, downloadPng, selectMono, uploadPng } from './helpers';

// End-to-end proof of the dither contract: the stage paints a raster whose
// pixels are the palette exactly, the DOM holds no glyph/text artifact, and the
// export downloads a real PNG. The default palette keeps the image's own
// colours; the stylized mono identity still paints its exact two inks.
test('upload paints a color-dithered raster (not glyphs) and downloads it', async ({ page }) => {
  await page.goto('/');

  const chooser = page.getByRole('button', { name: 'Choose image' });
  await expect(chooser).toBeVisible();
  await expect(page.locator('.sidebar input[type="file"]')).toHaveCount(0);

  await uploadPng(page, GRADIENT_32);

  // Pixels, not characters: the adaptive palette of a gray ramp holds several
  // neutral inks and the dither uses more than one of them.
  await expect
    .poll(async () => Object.keys((await canvasStats(page)).colors).length)
    .toBeGreaterThan(2);
  const stats = await canvasStats(page);
  for (const color of Object.keys(stats.colors)) {
    const [r, g, b] = color.split(',').map(Number);
    expect(Math.abs((r as number) - (g as number))).toBeLessThanOrEqual(2);
    expect(Math.abs((g as number) - (b as number))).toBeLessThanOrEqual(2);
  }
  expect(stats.width).toBeGreaterThan(0);
  expect(stats.height).toBeGreaterThan(0);

  // The ASCII era's text alternative is gone, and the canvas describes itself.
  await expect(page.locator('pre')).toHaveCount(0);
  const canvas = page.getByTestId('dither-canvas');
  await expect(canvas).toHaveAttribute('role', 'img');
  await expect(canvas).toHaveAttribute('aria-label', /Dithered preview: \d+ × \d+ pixels/);
  await expect(page.getByTestId('status')).toContainText('Preview updated');

  const { filename, bytes } = await downloadPng(page);
  expect(filename).toBe('dither.png');
  expect(Array.from(bytes.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

  // The stylized mono identity keeps its byte-exact two inks.
  await selectMono(page);
  await expect.poll(async () => Object.keys((await canvasStats(page)).colors).length).toBe(2);
});
