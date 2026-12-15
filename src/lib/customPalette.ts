// Custom hex palette parsing: paste a .hex-style list (#rrggbb per token,
// commas/spaces/newlines as separators, #rgb shorthand accepted), dedupe in
// order, cap at the 256-entry indexed-PNG ceiling. Pure + total: malformed
// tokens are counted, never thrown, so the UI can say how many landed.

export type RgbTriple = readonly [number, number, number];

export interface ParsedHexPalette {
  colors: RgbTriple[];
  /** Non-empty tokens that are not valid 3/6-digit hex colours. */
  invalid: number;
}

export const MAX_CUSTOM_COLORS = 256;

const TOKEN = /^[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/;

export function parseHexPalette(text: string): ParsedHexPalette {
  const colors: RgbTriple[] = [];
  const seen = new Set<number>();
  let invalid = 0;
  for (const raw of text.split(/[\s,;]+/)) {
    const token = raw.replace(/^#/, '');
    if (token === '') continue;
    if (!TOKEN.test(token) || colors.length >= MAX_CUSTOM_COLORS) {
      invalid += 1;
      continue;
    }
    const full =
      token.length === 3
        ? token
            .split('')
            .map((c) => c + c)
            .join('')
        : token;
    const value = parseInt(full, 16);
    if (seen.has(value)) continue;
    seen.add(value);
    colors.push([(value >> 16) & 255, (value >> 8) & 255, value & 255]);
  }
  return { colors, invalid };
}

// RGB bytes for a parsed palette (the worker's explicit-palette contract).
export function paletteBytes(colors: readonly RgbTriple[]): Uint8Array {
  const bytes = new Uint8Array(colors.length * 3);
  colors.forEach((c, i) => {
    bytes[i * 3] = c[0];
    bytes[i * 3 + 1] = c[1];
    bytes[i * 3 + 2] = c[2];
  });
  return bytes;
}

// Fallback duo when the pasted text parses below the 2-ink floor: the
// conversion still produces a frame instead of an empty stage.
export const FALLBACK_CUSTOM: readonly RgbTriple[] = [
  [0, 0, 0],
  [255, 255, 255],
];
