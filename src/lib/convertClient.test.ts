import { describe, expect, it, vi } from 'vitest';
import {
  ConvertClient,
  createSyncBackend,
  createWorkerBackend,
  WORKER_TIMEOUT_MS,
  type ConvertBackend,
} from './convertClient';
import type { ConvertProgress, ConvertRequest, ConvertResponse } from '../types';

function whitePixels(): ImageData {
  const data = new Uint8ClampedArray([255, 255, 255, 255]);
  return { width: 1, height: 1, data } as ImageData;
}

function req(): Omit<ConvertRequest, 'id'> {
  return {
    pixels: whitePixels(),
    width: 4,
    height: 1,
    levels: 2,
    algorithm: 'floyd',
    edge: 'off',
  };
}

function frame(id: number, first = 0): ConvertResponse {
  return { id, width: 1, height: 1, levels: 2, indices: Uint8Array.from([first]) };
}

describe('ConvertClient latest-wins', () => {
  it('drops stale responses and keeps the newest frame', async () => {
    let releaseFirst!: (res: ConvertResponse) => void;
    const first = new Promise<ConvertResponse>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const backend: ConvertBackend = (r) => {
      calls += 1;
      if (calls === 1) return first;
      return Promise.resolve(frame(r.id, 1));
    };
    const client = new ConvertClient(backend);
    // Latest-only coalescing: the second request queues while the first is
    // in flight (backend still called once), then runs once released.
    const pendingFirst = client.request(req());
    const pendingSecond = client.request(req());
    expect(calls).toBe(1);
    releaseFirst(frame(1, 0));
    expect(await pendingFirst).toBeNull();
    await expect(pendingSecond).resolves.toMatchObject({ width: 1, height: 1, levels: 2 });
    expect((await pendingSecond)?.indices[0]).toBe(1);
    expect(calls).toBe(2);
  });

  it('coalesces rapid ticks: keeps only the newest, drops intermediates immediately', async () => {
    let releaseFirst!: (res: ConvertResponse) => void;
    const first = new Promise<ConvertResponse>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const backend: ConvertBackend = (r) => {
      calls += 1;
      if (calls === 1) return first;
      return Promise.resolve(frame(r.id, 1));
    };
    const client = new ConvertClient(backend);
    const p1 = client.request(req());
    const p2 = client.request(req());
    const p3 = client.request(req());
    // p2 was superseded by p3 while busy: resolved null immediately without
    // ever reaching the backend (kills drag backlog).
    await expect(p2).resolves.toBeNull();
    expect(calls).toBe(1);
    releaseFirst(frame(1, 0));
    expect(await p1).toBeNull();
    await expect(p3).resolves.toMatchObject({ width: 1, height: 1 });
    expect(calls).toBe(2);
  });

  it('resolves the single-flight happy path', async () => {
    const client = new ConvertClient(createSyncBackend());
    const res = await client.request(req());
    // 1x1 white sampled across 4 output pixels: every one reads the light end.
    expect(res?.width).toBe(4);
    expect(res?.height).toBe(1);
    expect(res?.levels).toBe(2);
    expect(Array.from(res?.indices ?? [])).toEqual([1, 1, 1, 1]);
  });

  it('threads algorithm and edge choices through the sync backend', async () => {
    const client = new ConvertClient(createSyncBackend());
    const grayPixels = (): ImageData => {
      const data = new Uint8ClampedArray(8 * 8 * 4);
      data.fill(128);
      for (let i = 3; i < data.length; i += 4) data[i] = 255;
      return { width: 8, height: 8, data } as ImageData;
    };
    const base = { ...req(), pixels: grayPixels(), width: 4, height: 4 };
    const threshold = await client.request({ ...base, algorithm: 'threshold' });
    const floyd = await client.request({
      ...base,
      pixels: grayPixels(),
      algorithm: 'floyd',
    });
    expect(threshold?.indices).toBeDefined();
    expect(floyd?.indices).toBeDefined();
    // Nearest-level quantisation of a flat mid-gray is one uniform value.
    expect(new Set(threshold?.indices ?? []).size).toBe(1);
    // Error diffusion breaks it into a pattern.
    expect(new Set(floyd?.indices ?? []).size).toBeGreaterThan(1);
  });

  it('ignores a backend response whose id does not match its request', async () => {
    const client = new ConvertClient(async () => frame(999));
    await expect(client.request(req())).resolves.toBeNull();
  });

  it('rejects a never-settling worker after a timeout instead of hanging', async () => {
    class SilentWorker {
      onmessage: unknown = null;
      onerror: unknown = null;
      onmessageerror: unknown = null;
      postMessage(): void {
        // Never responds and never errors: the stalled-worker hang shape.
      }
      terminate(): void {
        // noop
      }
    }
    vi.stubGlobal('Worker', SilentWorker);
    vi.useFakeTimers();
    try {
      const { backend, dispose } = createWorkerBackend();
      const pending = backend({ ...req(), id: 1 });
      const assertion = expect(pending).rejects.toThrow('worker timeout');
      await vi.advanceTimersByTimeAsync(WORKER_TIMEOUT_MS);
      await assertion;
      dispose();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('rejects a request made after dispose without waiting out the timeout', async () => {
    class SilentWorker {
      onmessage: unknown = null;
      onerror: unknown = null;
      onmessageerror: unknown = null;
      postMessage(): void {
        // A terminated worker answers nothing and fires no event, so this is
        // exactly the shape the disposed guard has to catch.
      }
      terminate(): void {
        // noop
      }
    }
    vi.stubGlobal('Worker', SilentWorker);
    vi.useFakeTimers();
    try {
      const { backend, dispose } = createWorkerBackend();
      dispose();
      // No timer advance: a disposed backend must refuse outright. Without the
      // guard this call would hang until WORKER_TIMEOUT_MS.
      await expect(backend({ ...req(), id: 1 })).rejects.toThrow('worker disposed');
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('rejects in-flight requests when the worker errors instead of hanging', async () => {
    type Handler = ((event: unknown) => void) | null;
    const targets: Array<{ onerror: Handler }> = [];
    class FakeWorker {
      onmessage: Handler = null;
      onerror: Handler = null;
      onmessageerror: Handler = null;
      constructor() {
        targets.push(this);
      }
      postMessage(): void {
        queueMicrotask(() => targets[0]?.onerror?.(new Error('worker boom')));
      }
      terminate(): void {
        // noop
      }
    }
    vi.stubGlobal('Worker', FakeWorker);
    try {
      const { backend, dispose } = createWorkerBackend();
      // Without onerror handling this promise never settles (empty preview).
      await expect(backend({ ...req(), id: 1 })).rejects.toThrow('worker boom');
      dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('ConvertClient progress', () => {
  type WorkerMessage = { data: unknown };
  type ProgressHandler = (event: WorkerMessage) => void;

  it('forwards worker progress for the latest in-flight id and drops stale progress', async () => {
    const workers: Array<{ onmessage: ProgressHandler | null }> = [];
    class RecordingWorker {
      onmessage: ProgressHandler | null = null;
      onerror: unknown = null;
      onmessageerror: unknown = null;
      constructor() {
        workers.push(this);
      }
      postMessage(): void {
        // Responses are driven by hand through onmessage.
      }
      terminate(): void {
        // noop
      }
    }
    vi.stubGlobal('Worker', RecordingWorker);
    try {
      const { backend, dispose } = createWorkerBackend();
      const firstSeen: ConvertProgress[] = [];
      const secondSeen: ConvertProgress[] = [];
      const first = backend({ ...req(), id: 1 }, (info) => firstSeen.push(info));
      const worker = workers[0];
      worker?.onmessage?.({
        data: { type: 'progress', id: 1, phase: 'sample', done: 1, total: 4 },
      });
      expect(firstSeen).toEqual([{ phase: 'sample', done: 1, total: 4 }]);

      // Newer request dispatched: id 1 progress is stale and dropped silently.
      const second = backend({ ...req(), id: 2 }, (info) => secondSeen.push(info));
      worker?.onmessage?.({
        data: { type: 'progress', id: 1, phase: 'quantize', done: 4, total: 4 },
      });
      expect(firstSeen).toHaveLength(1);
      expect(secondSeen).toHaveLength(0);
      worker?.onmessage?.({
        data: { type: 'progress', id: 2, phase: 'sample', done: 1, total: 4 },
      });
      expect(secondSeen).toEqual([{ phase: 'sample', done: 1, total: 4 }]);

      // Progress never resolves a request: both stay pending after a flush.
      let settled = 0;
      void first.then(() => {
        settled += 1;
      });
      void second.then(() => {
        settled += 1;
      });
      await Promise.resolve();
      expect(settled).toBe(0);

      // Result messages keep the plain ConvertResponse shape and resolve by id.
      worker?.onmessage?.({ data: frame(1, 0) });
      await expect(first).resolves.toMatchObject({ id: 1, levels: 2 });
      worker?.onmessage?.({ data: frame(2, 1) });
      await expect(second).resolves.toMatchObject({ id: 2, levels: 2 });
      dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the worker timeout armed across progress messages', async () => {
    const workers: Array<{ onmessage: ProgressHandler | null }> = [];
    class ProgressWorker {
      onmessage: ProgressHandler | null = null;
      onerror: unknown = null;
      onmessageerror: unknown = null;
      constructor() {
        workers.push(this);
      }
      postMessage(): void {
        // Never responds: the timeout must still fire after progress.
      }
      terminate(): void {
        // noop
      }
    }
    vi.stubGlobal('Worker', ProgressWorker);
    vi.useFakeTimers();
    try {
      const { backend, dispose } = createWorkerBackend();
      const seen: ConvertProgress[] = [];
      const pending = backend({ ...req(), id: 7 }, (info) => seen.push(info));
      workers[0]?.onmessage?.({
        data: { type: 'progress', id: 7, phase: 'sample', done: 1, total: 2 },
      });
      expect(seen).toHaveLength(1);
      // Progress must not clear the timeout: the stalled worker still rejects.
      const assertion = expect(pending).rejects.toThrow('worker timeout');
      await vi.advanceTimersByTimeAsync(WORKER_TIMEOUT_MS);
      await assertion;
      dispose();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('threads per-request progress and suppresses progress from a superseded request', async () => {
    const handlers = new Map<number, (info: ConvertProgress) => void>();
    let releaseFirst!: (res: ConvertResponse) => void;
    const first = new Promise<ConvertResponse>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const backend: ConvertBackend = (r, onProgress) => {
      calls += 1;
      if (onProgress) handlers.set(r.id, onProgress);
      if (calls === 1) return first;
      return Promise.resolve(frame(r.id, 1));
    };
    const client = new ConvertClient(backend);
    const firstSeen: ConvertProgress[] = [];
    const secondSeen: ConvertProgress[] = [];
    const p1 = client.request(req(), (info) => firstSeen.push(info));
    const p2 = client.request(req(), (info) => secondSeen.push(info));
    expect(calls).toBe(1);

    // id 1 is in flight but already superseded by the queued id 2: its
    // progress must not reach any caller callback.
    handlers.get(1)?.({ phase: 'sample', done: 1, total: 2 });
    expect(firstSeen).toHaveLength(0);
    expect(secondSeen).toHaveLength(0);

    releaseFirst(frame(1, 0));
    await expect(p1).resolves.toBeNull();
    await expect(p2).resolves.toMatchObject({ width: 1, height: 1 });
    expect(calls).toBe(2);

    // Delivery is guarded by the latest request id, not by settlement.
    handlers.get(2)?.({ phase: 'quantize', done: 2, total: 2 });
    expect(secondSeen).toEqual([{ phase: 'quantize', done: 2, total: 2 }]);
  });

  it('keeps the sync backend final-only (no progress emission)', async () => {
    const seen: ConvertProgress[] = [];
    const backend = createSyncBackend();
    const res = await backend({ ...req(), id: 1 }, (info) => seen.push(info));
    expect(seen).toHaveLength(0);
    expect(res.id).toBe(1);
    expect(res.indices).toHaveLength(4);
  });
});
