import { describe, expect, it } from 'vitest';
import { paintSampleScene, SAMPLE_HEIGHT, SAMPLE_WIDTH, type SampleContext } from './sample';

describe('sample scene', () => {
  it('paints a deterministic scene (gradient, sun, ground) with no randomness', () => {
    const calls: string[] = [];
    let gradients = 0;
    const ctx = {
      fillStyle: '',
      createLinearGradient: () => {
        gradients += 1;
        return { addColorStop: () => undefined };
      },
      fillRect: () => calls.push('fillRect'),
      beginPath: () => calls.push('beginPath'),
      arc: () => calls.push('arc'),
      moveTo: () => calls.push('moveTo'),
      lineTo: () => calls.push('lineTo'),
      closePath: () => calls.push('closePath'),
      fill: () => calls.push('fill'),
    } as unknown as SampleContext;
    paintSampleScene(ctx, SAMPLE_WIDTH, SAMPLE_HEIGHT);
    expect(gradients).toBe(1);
    expect(calls).toContain('arc');
    // ~90 seeded star attempts fade out by height, plus sky/sea/bands.
    expect(calls.filter((c) => c === 'fillRect').length).toBeGreaterThan(40);
    const again: string[] = [];
    const ctx2 = { ...ctx, fillRect: () => again.push('fillRect') } as unknown as SampleContext;
    paintSampleScene(ctx2, SAMPLE_WIDTH, SAMPLE_HEIGHT);
    expect(again.length).toBe(calls.filter((c) => c === 'fillRect').length);
  });
});
