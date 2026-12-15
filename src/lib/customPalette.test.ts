import { describe, expect, it } from 'vitest';
import { paletteBytes, parseHexPalette } from './customPalette';
import { ditherFrame } from './dither';

describe('parseHexPalette', () => {
  it('parses 6-digit tokens separated by spaces, commas and newlines', () => {
    const { colors, invalid } = parseHexPalette('#000000, #ff004d\n#f4f4f4');
    expect(invalid).toBe(0);
    expect(colors).toEqual([
      [0, 0, 0],
      [255, 0, 77],
      [244, 244, 244],
    ]);
  });

  it('expands 3-digit shorthand and dedupes in order', () => {
    const { colors } = parseHexPalette('#000 #000000 0f0');
    expect(colors).toEqual([
      [0, 0, 0],
      [0, 255, 0],
    ]);
  });

  it('counts malformed tokens instead of throwing', () => {
    const { colors, invalid } = parseHexPalette('red #12 #gggggg #ffffff');
    expect(colors).toEqual([[255, 255, 255]]);
    expect(invalid).toBe(3);
  });

  it('caps at 256 colours', () => {
    const text = Array.from({ length: 300 }, (_, i) => '#' + i.toString(16).padStart(6, '0')).join(
      ' ',
    );
    expect(parseHexPalette(text).colors.length).toBe(256);
  });

  it('bytes round-trip', () => {
    expect([
      ...paletteBytes([
        [1, 2, 3],
        [4, 5, 6],
      ]),
    ]).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe('halftone algorithm', () => {
  const solid = (v: number, w = 60, h = 60) => {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
      data[i + 3] = 255;
    }
    return { data, width: w, height: h };
  };

  it('paints solid black fully inked and solid white fully paper', () => {
    const black = ditherFrame(solid(0), {
      width: 60,
      height: 60,
      levels: 2,
      algorithm: 'halftone',
    });
    expect([...new Set(black.indices)]).toEqual([0]);
    const white = ditherFrame(solid(255), {
      width: 60,
      height: 60,
      levels: 2,
      algorithm: 'halftone',
    });
    expect([...new Set(white.indices)]).toEqual([1]);
  });

  it('mid grey mixes both inks with coverage near the tone', () => {
    // Luminance is sampled in linear light: sRGB 186 is ~50% linear ink
    // coverage (sRGB 128 would be ~22% linear and read much darker).
    const grey = ditherFrame(solid(186), {
      width: 60,
      height: 60,
      levels: 2,
      algorithm: 'halftone',
    });
    const ink = grey.indices.filter((v) => v === 0).length / grey.indices.length;
    expect(ink).toBeGreaterThan(0.35);
    expect(ink).toBeLessThan(0.65);
  });

  it('explicit paletteRgb path quantises against exactly those inks', () => {
    const paletteRgb = paletteBytes([
      [10, 10, 10],
      [250, 240, 230],
    ]);
    const frame = ditherFrame(solid(255), {
      width: 60,
      height: 60,
      levels: 2,
      algorithm: 'threshold',
      paletteRgb,
    });
    expect(frame.levels).toBe(2);
    expect([...new Set(frame.indices)]).toEqual([1]);
    expect(frame.palette).toBeDefined();
  });
});
