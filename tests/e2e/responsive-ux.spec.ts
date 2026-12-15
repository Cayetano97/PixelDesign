// Responsive editor UX: desktop + 375px layouts keep no new overflow, focus
// stays visible, and reduced-motion kills the added transitions. Chromium only.

import { expect, test, type Page } from '@playwright/test';
import { GRADIENT_32 } from './helpers';

async function upload(page: Page): Promise<void> {
  await page.locator('input[type="file"]').setInputFiles({
    name: 'gradient.png',
    mimeType: 'image/png',
    buffer: Buffer.from(GRADIENT_32, 'base64'),
  });
  await expect(page.getByTestId('dither-canvas')).toBeVisible();
  await expect(page.getByTestId('preview-pending')).toHaveCount(0);
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
}

test('desktop layout: groups, focus, no overflow', async ({ page }) => {
  await page.goto('/');
  await upload(page);

  // Sub-group headings render flat (no cards): type only.
  await expect(page.getByRole('heading', { name: 'Size', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Dither', exact: true })).toBeVisible();

  // One PNG target with a frame; no extra option controls crept into the bar.
  await expect(page.getByRole('button', { name: /Download PNG/ })).toBeEnabled();
  const actionsBox = await page.locator('.export-actions').boundingBox();
  expect(actionsBox).not.toBeNull();
  await expect(page.locator('.png-options')).toHaveCount(0);

  // Keyboard focus lands visibly (2px focus ring preserved).
  const focusTarget = page.locator('#cols-range');
  await focusTarget.focus();
  await expect(focusTarget).toBeFocused();
  const outline = await focusTarget.evaluate((el) => getComputedStyle(el).outlineWidth);
  expect(outline).not.toBe('0px');

  await expectNoHorizontalOverflow(page);
});

test('375px layout: icon row keeps budget, no overflow', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto('/');
  await upload(page);

  // Icon-only action keeps the 44px target without widening the header.
  const pngButton = page.getByRole('button', { name: /Download PNG/ });
  await expect(pngButton).toBeVisible();
  const buttonWidth = await pngButton.evaluate((el) => el.getBoundingClientRect().width);
  expect(buttonWidth).toBeLessThanOrEqual(48);

  const groupBox = await page.locator('.export-group').boundingBox();
  expect(groupBox).not.toBeNull();
  await expect(page.locator('.png-options')).toHaveCount(0);

  // Statusbar layout untouched: still a flex footer.
  const statusbarDisplay = await page
    .locator('footer.statusbar')
    .evaluate((el) => getComputedStyle(el).display);
  expect(statusbarDisplay).toBe('flex');

  await expectNoHorizontalOverflow(page);
});

test('reduced motion disables the added transitions', async ({ browser }) => {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  const page = await context.newPage();
  await page.goto('/');
  await upload(page);

  // The global reduce kill strips transitions (0s computed). Only persistent
  // elements are checked: the drop overlay renders solely during an active
  // drag, so it cannot be sampled in a static load.
  for (const selector of ['.cols-number', '.statusbar-status']) {
    const durations = await page
      .locator(selector)
      .first()
      .evaluate((el) => getComputedStyle(el).transitionDuration);
    for (const part of durations.split(',')) {
      expect(['0s', ''].includes(part.trim())).toBe(true);
    }
  }
  await context.close();
});
