import { describe, expect, it } from 'vitest';
import { paintAscii, type AsciiContext } from './ascii';

function stubCtx() {
  const calls: Array<{ text: string; x: number; y: number; fill: string }> = [];
  let fill = '';
  const ctx: AsciiContext & { calls: typeof calls } = {
    calls,
    get fillStyle() {
      return fill;
    },
    set fillStyle(value: string) {
      fill = value;
    },
    font: '',
    textAlign: '',
    textBaseline: '',
    fillRect: () => undefined,
    fillText: (text: string, x: number, y: number) => {
      calls.push({ text, x, y, fill });
    },
  };
  return ctx;
}

describe('paintAscii', () => {
  it('draws mono ink for every glyph and skips empty runs', () => {
    const ctx = stubCtx();
    paintAscii(
      ctx,
      { width: 3, height: 1, levels: 2, indices: new Uint8Array([0, 1, 1]) },
      'mono',
      { ramp: 'binary', colour: 'mono', invert: false, cellW: 10, cellH: 20 },
    );
    expect(ctx.calls).toHaveLength(1);
    expect(ctx.calls[0]?.text).toBe('11');
    expect(ctx.calls[0]?.fill).toBe('rgb(242,240,235)');
  });

  it('draws cell colours in cell mode', () => {
    const ctx = stubCtx();
    paintAscii(
      ctx,
      { width: 2, height: 1, levels: 4, indices: new Uint8Array([3, 0]) },
      'gameboy',
      { ramp: 'blocks', colour: 'cell', invert: false, cellW: 10, cellH: 20 },
    );
    expect(ctx.calls).toHaveLength(1);
    expect(ctx.calls[0]?.fill).toBe('rgb(155,188,15)');
  });
});
