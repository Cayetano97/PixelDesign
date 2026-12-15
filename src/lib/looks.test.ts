import { describe, expect, it } from 'vitest';
import { LOOKS, lookFor } from './looks';

describe('look presets', () => {
  it('exposes the three documented recipes', () => {
    expect(LOOKS.map((look) => [look.id, look.colors, look.algorithm])).toEqual([
      ['duotone', 2, 'bayer8'],
      ['print', 8, 'bayer8'],
      ['photo', 32, 'floyd'],
    ]);
  });

  it('detects the active look from the color count and algorithm', () => {
    expect(lookFor(2, 'bayer8')).toBe('duotone');
    expect(lookFor(8, 'bayer8')).toBe('print');
    expect(lookFor(32, 'floyd')).toBe('photo');
    expect(lookFor(16, 'bayer8')).toBeNull();
    expect(lookFor(2, 'floyd')).toBeNull();
  });
});
