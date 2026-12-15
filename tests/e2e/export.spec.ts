import { expect, test } from '@playwright/test';
import {
  GRADIENT_32,
  canvasStats,
  decodeIndexedPng,
  downloadPng,
  selectMono,
  uploadPng,
} from './helpers';

test('PNG export is an indexed raster with the exact palette and preview dims', async ({
  page,
}) => {
  await page.goto('/');
  await uploadPng(page, GRADIENT_32);

  // Color default: the adaptive palette travels into PLTE byte-exactly, so
  // every painted colour is an indexed entry of the exported file.
  const stats = await canvasStats(page);
  const first = await downloadPng(page);
  expect(first.filename).toBe('dither.png');
  const png = decodeIndexedPng(first.bytes);
  expect(png.colorType).toBe(3);
  // More than 16 inks cannot be packed at 4 bits: the encoder must use 8.
  const painted = Object.keys(stats.colors).map((color) => color.split(',').map(Number));
  expect(painted.length).toBeGreaterThan(2);
  if (painted.length > 16) expect(png.bitDepth).toBe(8);
  for (const color of painted) expect(png.palette).toContainEqual(color);
  // Native 1:1: the export matches the preview raster dimensions, and every
  // index points inside the palette.
  expect(png.width).toBe(stats.width);
  expect(png.height).toBe(stats.height);
  expect(png.indices.every((index) => index < png.palette.length)).toBe(true);

  // Mono: two colours -> 1-bit indexed PNG with its exact bytes.
  await selectMono(page);
  const second = await downloadPng(page);
  const mono = decodeIndexedPng(second.bytes);
  expect(mono.bitDepth).toBe(1);
  expect(mono.palette).toEqual([
    [10, 10, 10],
    [242, 240, 235],
  ]);
  expect([...new Set(mono.indices)].sort()).toEqual([0, 1]);

  // A four-level palette must switch the encoder to 4-bit with its exact bytes.
  await page.getByRole('radio', { name: /Game Boy/ }).check();
  await expect.poll(async () => Object.keys((await canvasStats(page)).colors).length).toBe(4);
  const third = await downloadPng(page);
  const gameboy = decodeIndexedPng(third.bytes);
  expect(gameboy.bitDepth).toBe(4);
  expect(gameboy.palette).toEqual([
    [15, 56, 15],
    [48, 98, 48],
    [139, 172, 15],
    [155, 188, 15],
  ]);
  expect(new Set(gameboy.indices).size).toBe(4);
});
