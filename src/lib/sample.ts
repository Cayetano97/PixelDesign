// Built-in sample scene: drawn procedurally on an offscreen canvas (no
// network, no bundled bytes) and fed through the normal File intake, so
// first paint works with zero files chosen. Deterministic (LCG stars) so
// every visitor dithers the exact same picture.

export const SAMPLE_WIDTH = 640;
export const SAMPLE_HEIGHT = 480;

export interface SampleContext {
  fillStyle: string | CanvasGradient | CanvasPattern;
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): CanvasGradient;
  fillRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  arc(x: number, y: number, r: number, start: number, end: number): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
  fill(): void;
}

// A tiny LCG (Numerical Recipes constants) - deterministic star field.
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export function paintSampleScene(ctx: SampleContext, width: number, height: number): void {
  const horizon = height * 0.68;
  const sky = ctx.createLinearGradient(0, 0, 0, horizon);
  sky.addColorStop(0, '#1b2a4a');
  sky.addColorStop(0.55, '#c26a45');
  sky.addColorStop(1, '#f0a85a');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, width, horizon);
  // Stars fading into the dusk band.
  const rand = lcg(0x5eed);
  ctx.fillStyle = '#e8e6df';
  for (let i = 0; i < 90; i += 1) {
    const y = rand() * horizon * 0.55;
    if (rand() < y / (horizon * 0.55)) continue;
    ctx.fillRect(rand() * width, y, 2, 2);
  }
  // Low sun with a dither-friendly disc + horizon stripe.
  ctx.fillStyle = '#fff1e8';
  ctx.beginPath();
  ctx.arc(width * 0.62, horizon * 0.72, height * 0.17, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#f0a85a';
  ctx.fillRect(0, horizon * 0.86, width, height * 0.02);
  // Sea/grid foreground: dark ground with a lit reflection path.
  ctx.fillStyle = '#10151f';
  ctx.fillRect(0, horizon, width, height - horizon);
  ctx.fillStyle = '#7fd1c0';
  const pathW = width * 0.16;
  ctx.fillRect(width * 0.62 - pathW / 2, horizon, pathW, height - horizon);
  // Mountain silhouettes left and right (flat regions + hard edges).
  ctx.fillStyle = '#232a3a';
  ctx.beginPath();
  ctx.moveTo(0, horizon);
  ctx.lineTo(width * 0.18, horizon * 0.52);
  ctx.lineTo(width * 0.34, horizon * 0.8);
  ctx.lineTo(width * 0.44, horizon);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(width, horizon);
  ctx.lineTo(width * 0.82, horizon * 0.6);
  ctx.lineTo(width * 0.7, horizon * 0.85);
  ctx.lineTo(width * 0.6, horizon);
  ctx.closePath();
  ctx.fill();
  // Foreground band (near-black) grounds the composition.
  ctx.fillStyle = '#0a0d12';
  ctx.fillRect(0, height * 0.92, width, height * 0.08);
}

export async function createSampleFile(): Promise<File> {
  const canvas = document.createElement('canvas');
  canvas.width = SAMPLE_WIDTH;
  canvas.height = SAMPLE_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d context unavailable');
  paintSampleScene(ctx, SAMPLE_WIDTH, SAMPLE_HEIGHT);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('sample encode failed');
  return new File([blob], 'sample-scene.png', { type: 'image/png' });
}
