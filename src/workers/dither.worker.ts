// Module Worker: the dither sweep runs off the main thread so changing width
// or algorithm never janks the slider UI. Pure math lives in lib/dither.ts;
// this file is only the message adapter. Created via
// `new Worker(new URL(...), { type: 'module' })` so Vite bundles it.
//
// Latest-only coalescing lives in ConvertClient (main thread): at most one
// backend call is in flight plus one queued newest, so this serial handler
// never sees a drag backlog (queue depth <= 1). T1 progress messages are
// forwarded additively before the result. The index buffer is transferred
// back (zero-copy): one byte per output pixel.

import type {
  ConvertProgress,
  ConvertProgressMessage,
  ConvertRequest,
  ConvertResponse,
} from '../types';
import { ditherFrame } from '../lib/dither';

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<ConvertRequest>) => void) | null;
  postMessage: (
    message: ConvertResponse | ConvertProgressMessage,
    transfer?: Transferable[],
  ) => void;
};

scope.onmessage = (event: MessageEvent<ConvertRequest>) => {
  const req = event.data;
  const frame = ditherFrame(req.pixels, {
    width: req.width,
    height: req.height,
    levels: req.levels,
    colors: req.colors,
    paletteRgb: req.paletteRgb,
    algorithm: req.algorithm,
    edge: req.edge,
    // Progress is advisory and posted before the final result; the client
    // branches on `type === 'progress'` so it never resolves the request.
    onProgress: (info: ConvertProgress) => {
      scope.postMessage({ type: 'progress', id: req.id, ...info });
    },
  });
  scope.postMessage({ id: req.id, ...frame }, [frame.indices.buffer as ArrayBuffer]);
};

export {};
