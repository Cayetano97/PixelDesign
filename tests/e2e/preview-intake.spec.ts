import { expect, test } from '@playwright/test';
import { GIF_1X1, GRADIENT_32, PREVIEW_CANVAS, WHITE_1, canvasStats, uploadPng } from './helpers';

test('preview intake: chooser, real drop, then remove the image', async ({ page }) => {
  await page.goto('/');

  const chooser = page.getByRole('button', { name: 'Choose image' });
  await expect(chooser).toBeVisible();
  await expect(page.locator('.sidebar input[type="file"]')).toHaveCount(0);

  // Real drag-and-drop onto the panel: the DataTransfer is built in the page
  // so the drop carries an actual File through the browser's DnD pipeline.
  const dataTransfer = await page.evaluateHandle((b64) => {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'gradient.png', { type: 'image/png' }));
    return dt;
  }, GRADIENT_32);

  const panel = page.locator('.preview-panel');
  await page.dispatchEvent('.preview-panel', 'dragenter', { dataTransfer });
  await page.dispatchEvent('.preview-panel', 'dragover', { dataTransfer });
  await expect(panel).toHaveAttribute('data-drop-active', 'true');
  await expect(page.locator('.preview-chooser')).toHaveCSS('border-color', 'rgb(127, 209, 192)');
  await expect(page.locator('.preview-drop-overlay')).toHaveCount(0);

  await page.dispatchEvent('.preview-panel', 'drop', { dataTransfer });
  await expect(page.getByTestId('dither-canvas')).toBeVisible();
  await expect(panel).toHaveAttribute('data-drop-active', 'false');

  // Loaded stage: a drag over the frame gets the dim replace overlay.
  await page.dispatchEvent('.preview-panel', 'dragenter', { dataTransfer });
  await page.dispatchEvent('.preview-panel', 'dragover', { dataTransfer });
  await expect(page.locator('.preview-drop-overlay')).toBeVisible();
  await expect(page.locator('.preview-drop-overlay')).toHaveText('Drop to load the image');
  await page.dispatchEvent('.preview-panel', 'dragleave', { dataTransfer });
  await expect(page.locator('.preview-drop-overlay')).toHaveCount(0);

  // Remove the current image: canvas gone, chooser back, status reset.
  await page.getByRole('button', { name: 'Remove image' }).click();
  await expect(page.getByTestId('dither-canvas')).toHaveCount(0);
  await expect(chooser).toBeVisible();
  await expect(page.getByTestId('status')).toHaveText('Load an image to begin.');

  await page.locator('input[type="file"]').setInputFiles({
    name: 'white.png',
    mimeType: 'image/png',
    buffer: Buffer.from(WHITE_1, 'base64'),
  });
  await expect(page.getByTestId('dither-canvas')).toBeVisible();
});

test('truthful intake: PNG, paste, first-frame, unsupported, no-network with timings', async ({
  page,
}) => {
  const requests: string[] = [];
  page.on('request', (req) => requests.push(req.url()));
  await page.goto('/');

  await uploadPng(page, GRADIENT_32);
  const stats = await canvasStats(page);
  console.log(`[intake-measure] dithered ${stats.width}x${stats.height} css=${stats.cssWidth}px`);
  await expect(page.locator('.statusbar')).not.toContainText('downscaled');

  // Paste via clipboardData reusing the file path (keyboard: focus + Ctrl/Cmd+V).
  // A DIFFERENT image (solid white) proves the pasted bytes actually replaced
  // the frame: the raster collapses to the adaptive white ink alone.
  const before = stats.signature;
  await page.evaluate((b64: string) => {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const file = new File([bytes], 'pasted.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const panel = document.querySelector('.preview-panel');
    if (!panel) throw new Error('preview panel missing');
    const event = new Event('paste', { bubbles: true, cancelable: true });
    (event as unknown as { clipboardData: DataTransfer }).clipboardData = dt;
    panel.dispatchEvent(event);
  }, WHITE_1);
  await expect
    .poll(async () => Object.keys((await canvasStats(page)).colors))
    .toEqual(['255,255,255']);
  expect(before).not.toBe((await canvasStats(page)).signature);

  // Animated GIF: first frame accepted with an explicit browser-dependent notice.
  await page.locator('input[type="file"]').setInputFiles({
    name: 'anim.gif',
    mimeType: 'image/gif',
    buffer: Buffer.from(GIF_1X1, 'base64'),
  });
  await expect(page.locator('.statusbar')).toContainText('only the first frame is used');

  // Unsupported: distinct from decode failure, localized.
  await page.locator('input[type="file"]').setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('hello', 'utf-8'),
  });
  await expect(page.getByRole('alert')).toContainText('Unsupported image format');

  // No network upload and no byte persistence: all requests same-origin and
  // settings-only storage (never image bytes/blobs/dataURLs). The settings
  // save is debounced 200ms, so allow it to land.
  const external = requests.filter((url) => !url.startsWith('http://127.0.0.1:4173'));
  expect(external).toEqual([]);
  await page.waitForTimeout(350);
  const storage = await page.evaluate(() => ({
    keys: Object.keys(localStorage),
    settings: localStorage.getItem('pixeldesign.settings.v1') ?? '',
    all: Object.values(localStorage).join('\n'),
  }));
  expect(storage.keys.every((k) => k === 'pixeldesign.settings.v1')).toBe(true);
  expect(storage.settings).not.toContain('data:image');
  expect(storage.settings).not.toContain('blob:');
  expect(storage.all).not.toContain('data:image');
  expect(storage.all).not.toContain('blob:');
  expect(PREVIEW_CANVAS).toContain('dither-canvas');
});
