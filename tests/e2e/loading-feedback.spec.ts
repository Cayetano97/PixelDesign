// Loading feedback: the pending layer is additive (never covers the art), the
// skeleton previews a dither field, and the export strip reports its phases.

import { expect, test } from '@playwright/test';
import { GRADIENT_32, canvasStats, uploadPng } from './helpers';

test('a reconversion shows the pending pill over the untouched canvas', async ({ page }) => {
  // Deterministic pending window: delay worker responses instead of racing a
  // sub-frame conversion. 800ms sits well inside the app's 4s worker timeout.
  await page.addInitScript(() => {
    const Native = window.Worker;
    window.Worker = class extends Native {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        const post = this.postMessage.bind(this) as (
          message: unknown,
          transfer?: Transferable[],
        ) => void;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        this.postMessage = ((message: any, transfer?: Transferable[]) =>
          setTimeout(() => post(message, transfer), 800)) as Worker['postMessage'];
      }
    };
  });
  await page.goto('/');
  await uploadPng(page, GRADIENT_32);
  const before = await canvasStats(page);

  // A first conversion under the delayed worker proves the skeleton state.
  await page.getByRole('spinbutton', { name: 'Exact width' }).fill('120');
  await page.getByRole('spinbutton', { name: 'Exact width' }).press('Enter');

  // While pending, the art stays painted (the pending layer is additive):
  // the pill appears over the still-mounted canvas.
  const pill = page.getByTestId('preview-pending');
  await expect(pill).toBeVisible({ timeout: 5000 });
  await expect(page.getByTestId('dither-canvas')).toBeVisible();
  await expect(pill).toHaveText(/Dithering/);

  await expect(pill).toHaveCount(0, { timeout: 15_000 });
  await expect.poll(async () => (await canvasStats(page)).cssWidth).toBe(120);
  expect(before.cssWidth).not.toBe(120);
  await expect(page.getByTestId('status')).toContainText('Preview updated');
});

test('the export strip reports its phases and then settles', async ({ page }) => {
  // Delay the code-split PNG chunk so the "preparing" phase is observable.
  await page.route(/\/assets\/pngExport-.*\.js$/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue();
  });
  await page.goto('/');
  await uploadPng(page, GRADIENT_32);

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download PNG' }).click();
  const progress = page.getByTestId('export-progress');
  await expect(progress).toBeVisible();
  await expect(progress).toHaveAttribute('aria-label', /PNG/);
  await expect(page.getByRole('button', { name: 'Download PNG' })).toBeDisabled();

  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('dither.png');
  await expect(progress).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByTestId('status')).toContainText('PNG downloaded');
});

test('reduced motion renders the loading state without animation', async ({ browser }) => {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  const page = await context.newPage();
  // Same deterministic pending window as above: the skeleton is guaranteed to
  // be on screen long enough to inspect.
  await page.addInitScript(() => {
    const Native = window.Worker;
    window.Worker = class extends Native {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        const post = this.postMessage.bind(this) as (
          message: unknown,
          transfer?: Transferable[],
        ) => void;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        this.postMessage = ((message: any, transfer?: Transferable[]) =>
          setTimeout(() => post(message, transfer), 800)) as Worker['postMessage'];
      }
    };
  });
  await page.goto('/');

  await page.locator('input[type="file"]').setInputFiles({
    name: 'gradient.png',
    mimeType: 'image/png',
    buffer: Buffer.from(GRADIENT_32, 'base64'),
  });

  const skeleton = page.locator('.dither-skel');
  await expect(skeleton).toBeVisible();
  await expect(skeleton).toHaveClass(/is-static/);
  const animation = await skeleton
    .locator('.dither-skel-field')
    .evaluate((el) => getComputedStyle(el).animationName);
  expect(animation).toBe('none');

  // The settled canvas still paints (instant swap, no crossfade animation).
  await expect(page.getByTestId('dither-canvas')).toBeVisible({ timeout: 15_000 });
  await context.close();
});
