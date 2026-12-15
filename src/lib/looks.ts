// Look presets: one click sets the adaptive palette size and the algorithm
// together. They exist because the two levers interact - a visible screen
// needs few inks, while photographic colour needs many - and the useful
// combinations are three, not the full cross-product.
//
// `duotone` is the two-ink print screen (blue/white skies, black/cream
// portraits); `print` keeps eight inks so the image stays colourful while the
// ordered screen is still visible; `photo` is the faithful full-colour dither.

import type { DitherAlgorithm } from '../types';

export type LookId = 'duotone' | 'print' | 'photo';

export interface Look {
  readonly id: LookId;
  readonly colors: number;
  readonly algorithm: DitherAlgorithm;
}

export const LOOKS: readonly Look[] = [
  { id: 'duotone', colors: 2, algorithm: 'bayer8' },
  { id: 'print', colors: 8, algorithm: 'bayer8' },
  { id: 'photo', colors: 32, algorithm: 'floyd' },
];

export function lookFor(colors: number, algorithm: DitherAlgorithm): LookId | null {
  const match = LOOKS.find((look) => look.colors === colors && look.algorithm === algorithm);
  return match ? match.id : null;
}
