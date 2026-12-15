// Conversion client: latest-only coalescing around an async backend
// (module Worker in production, synchronous fallback where Workers or
// transferables are unavailable). At most one backend call is in flight;
// while busy only the newest request is kept (intermediate ids resolve to
// null immediately, so drag backlog can never build). Stale responses also
// resolve to null so the caller only ever renders the newest raster.
//
// Pool note: a fixed worker pool with row-sharded dithering was considered
// and deliberately skipped. The sampled proxy is exactly the output raster
// (<= 500k pixels, one byte per pixel out), so the remaining work is one
// serial quantisation pass; a pool would add fan-out/concat ordering and
// multi-worker lifecycle for negligible gain.
//
// Additive progress: the worker backend forwards progress messages only for
// the latest in-flight id and never lets them settle a request; the client
// also suppresses progress from superseded requests, and the sync backend
// stays final-only (callers must tolerate a progress-less run).

import type {
  ConvertProgress,
  ConvertProgressMessage,
  ConvertRequest,
  ConvertResponse,
} from '../types';
import { ditherFrame } from './dither';

export type ConvertBackend = (
  req: ConvertRequest,
  onProgress?: (info: ConvertProgress) => void,
) => Promise<ConvertResponse>;

// T1 message narrowing: result messages carry no `type` field, progress
// messages always do.
function isProgressMessage(
  data: ConvertResponse | ConvertProgressMessage,
): data is ConvertProgressMessage {
  return 'type' in data && data.type === 'progress';
}

interface PendingSlot {
  id: number;
  req: Omit<ConvertRequest, 'id'>;
  onProgress?: (info: ConvertProgress) => void;
  resolve: (res: ConvertResponse | null) => void;
  reject: (err: unknown) => void;
}

export class ConvertClient {
  private seq = 0;
  private latest = 0;
  private busy = false;
  private pending: PendingSlot | null = null;
  private readonly backend: ConvertBackend;

  constructor(backend: ConvertBackend) {
    this.backend = backend;
  }

  // T1: optional per-request progress. Additive only - the callback never
  // settles the request, and null still means "superseded, ignore".
  request(
    req: Omit<ConvertRequest, 'id'>,
    onProgress?: (info: ConvertProgress) => void,
  ): Promise<ConvertResponse | null> {
    const id = (this.seq += 1);
    this.latest = id;
    if (this.busy) {
      // Busy: keep only the newest. Drop the previously queued intermediate
      // (if any) by resolving it to null immediately - the caller treats
      // null as "superseded, ignore" and never triggers error fallback.
      const dropped = this.pending;
      this.pending = null;
      dropped?.resolve(null);
      return new Promise<ConvertResponse | null>((resolve, reject) => {
        this.pending = { id, req, onProgress, resolve, reject };
      });
    }
    return this.run(id, req, onProgress);
  }

  private async run(
    id: number,
    req: Omit<ConvertRequest, 'id'>,
    onProgress?: (info: ConvertProgress) => void,
  ): Promise<ConvertResponse | null> {
    this.busy = true;
    // Client-level stale guard: a superseded request can still be the one in
    // flight (the newest is queued), so only the latest requested id may
    // reach the caller's callback.
    const guarded =
      onProgress === undefined
        ? undefined
        : (info: ConvertProgress): void => {
            if (id === this.latest) onProgress(info);
          };
    try {
      const res = await this.backend({ ...req, id }, guarded);
      if (id !== this.latest || res.id !== id) return null;
      return res;
    } finally {
      this.busy = false;
      // Drain the newest queued request (if any) outside the await above;
      // this section runs synchronously so no new request can interleave
      // between clearing the slot and re-entering run().
      const next = this.pending;
      this.pending = null;
      if (next) {
        void this.run(next.id, next.req, next.onProgress).then(next.resolve, next.reject);
      }
    }
  }
}

export interface BackendHandle {
  backend: ConvertBackend;
  dispose: () => void;
}

// Sync backend stays final-only: it never emits progress, so callers must
// treat a progress-less conversion as indeterminate.
export function createSyncBackend(): ConvertBackend {
  return async (req) => ({
    id: req.id,
    ...ditherFrame(req.pixels, {
      width: req.width,
      height: req.height,
      levels: req.levels,
      colors: req.colors,
      paletteRgb: req.paletteRgb,
      algorithm: req.algorithm,
      edge: req.edge,
    }),
  });
}

export type WorkerHandle = BackendHandle;

// Worker that never answers (stalled module worker, CSP worker-src block,
// stale chunk) leaves the request pending forever: race each request against
// a timeout so the caller's .catch can fall back to sync conversion.
export const WORKER_TIMEOUT_MS = 4000;

// Production backend: pixel loops run off-thread; the pixel buffer is
// transferred (zero-copy), so callers MUST NOT reuse `pixels` afterwards.
// Transfer neutering is intentionally kept (not copied) for the small P0
// proxy: the buffer is ~200KB (<1MB) so a cache-miss re-read is ~1ms and
// irrelevant, while zero-copy keeps each slider tick allocation-free on
// the postMessage path. The App pixel cache stays keyed by bitmap+cols+rows
// and re-reads only when detached or when the target density changed.
export function createWorkerBackend(): WorkerHandle {
  const worker = new Worker(new URL('../workers/dither.worker.ts', import.meta.url), {
    type: 'module',
  });
  const pending = new Map<
    number,
    {
      resolve: (res: ConvertResponse) => void;
      reject: (err: unknown) => void;
      onProgress?: (info: ConvertProgress) => void;
    }
  >();
  // T1: id of the most recently dispatched request. Progress for any other id
  // is stale (the caller moved on) and is dropped silently.
  let latestInFlight = 0;
  const settleReject = (id: number, err: unknown): void => {
    const entry = pending.get(id);
    pending.delete(id);
    entry?.reject(err);
  };
  const failAll = (err: unknown): void => {
    const entries = [...pending.values()];
    pending.clear();
    for (const entry of entries) entry.reject(err);
  };
  worker.onmessage = (event: MessageEvent<ConvertResponse | ConvertProgressMessage>) => {
    const data = event.data;
    // T1: branch on progress BEFORE the pending-id lookup. Progress is
    // additive: it never resolves a request and never clears its timeout.
    if (isProgressMessage(data)) {
      if (data.id === latestInFlight) {
        pending.get(data.id)?.onProgress?.({
          phase: data.phase,
          done: data.done,
          total: data.total,
        });
      }
      return;
    }
    const entry = pending.get(data.id);
    pending.delete(data.id);
    entry?.resolve(data);
  };
  // Without these, any Worker runtime failure (load error, uncaught
  // exception in the pixel loop) leaves every in-flight request pending
  // forever and the preview stuck empty with no error. Reject instead.
  worker.onerror = (event) => {
    const detail: unknown = (event as ErrorEvent | undefined)?.error;
    failAll(
      detail instanceof Error
        ? detail
        : new Error(
            typeof (event as ErrorEvent | undefined)?.message === 'string' &&
              (event as ErrorEvent).message.length > 0
              ? (event as ErrorEvent).message
              : 'worker error',
          ),
    );
  };
  worker.onmessageerror = () => {
    failAll(new Error('worker message error'));
  };
  // A terminated worker answers nothing at all: terminate() fires no event (the
  // HTML spec has no notification for it) and postMessage silently drops on a
  // disentangled port instead of throwing, so neither onerror above nor the
  // try/catch below can see it, and the request timeout is the only detector.
  // Refusing requests once disposed turns that 4s stall into a synchronous
  // rejection the caller can fall back from immediately.
  let disposed = false;
  const backend: ConvertBackend = (req, onProgress) =>
    new Promise<ConvertResponse>((resolve, reject) => {
      if (disposed) {
        reject(new Error('worker disposed'));
        return;
      }
      latestInFlight = req.id;
      const timer = setTimeout(() => {
        settleReject(req.id, new Error('worker timeout'));
      }, WORKER_TIMEOUT_MS);
      pending.set(req.id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
        onProgress,
      });
      try {
        worker.postMessage(req, [req.pixels.data.buffer]);
      } catch (err) {
        clearTimeout(timer);
        settleReject(req.id, err);
      }
    });
  return {
    backend,
    dispose: () => {
      disposed = true;
      failAll(new Error('worker terminated'));
      worker.terminate();
    },
  };
}
