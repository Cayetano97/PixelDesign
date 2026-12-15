import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ClipboardEvent, CSSProperties, DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { DitherAlgorithm, PaletteId } from '../types';
import { paintAscii } from '../lib/ascii';
import type { RenderMode } from '../lib/modes';
import type { ConvertFrame } from '../lib/dither';
import { frameColors, indicesToRgba } from '../lib/raster';
import { fitScale } from '../lib/fit';
import { assertOutputPixelBudget } from '../lib/limits';
import { CONVERSION_DEBOUNCE_MS } from '../lib/timing';

interface PreviewProps {
  frame: ConvertFrame | null;
  cell: number;
  palette: PaletteId;
  algorithm: DitherAlgorithm;
  // Render mode + ASCII display choices. Optional so older fixtures render
  // as dither; App always passes the live settings.
  mode?: RenderMode;
  asciiRamp?: 'classic' | 'blocks' | 'dots' | 'binary';
  asciiColour?: 'cell' | 'mono';
  asciiInvert?: boolean;
  // View-original compare (session state owned by App).
  showOriginal?: boolean;
  originalData?: ImageData | null;
  onToggleOriginal?: () => void;
  error?: string | null;
  isConverting?: boolean;
  isReconverting?: boolean;
  // Phase model: decode = bitmap load, prepare = paint yield + readback +
  // edits/tonal application, convert = the worker/sync dither sweep.
  isLoadingImage?: boolean;
  convertPhase?: 'prepare' | 'convert' | null;
  convertProgress?: { done: number; total: number } | null;
  hasImage?: boolean;
  onFile?: (file: File) => void;
  onSample?: () => void;
  onClear?: () => void;
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// Strong ease-out for the frame crossfade; mirrors --ease-enter in CSS.
const EASE_ENTER = 'cubic-bezier(0.23, 1, 0.32, 1)';

const MAX_PREVIEW_CANVAS_PIXELS = 16_000_000;
const MAX_PREVIEW_CANVAS_EDGE = 16_384;
// Retina cap: beyond 2x the backing store costs pixels nobody can resolve.
const MAX_DEVICE_PIXEL_RATIO = 2;

// Turning indices into pixels is the one hot step in the paint path: one
// palette-index lookup per output pixel. The result is cached by frame
// identity (plus palette), because cell-size drags repaint the SAME frame
// dozens of times and must not rebuild the raster each time. The frame's own
// palette wins over the selected id (adaptive colour path).
function buildRaster(frame: ConvertFrame, paletteId: PaletteId): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = frame.width;
  canvas.height = frame.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d context unavailable');
  const image = ctx.createImageData(frame.width, frame.height);
  indicesToRgba(frame.indices, frameColors(frame, paletteId), image.data);
  ctx.putImageData(image, 0, 0);
  return canvas;
}

// Loading placeholder: a checkerboard field is literally what a 50% dither
// looks like, so the skeleton previews the artifact instead of hiding it. One
// motion layer (opacity breath) on a single masked node; reduced-motion
// renders it static.
function DitherSkeleton({ cell }: { cell: number }) {
  const reducedMotion = useMemo(prefersReducedMotion, []);
  const style = { '--skel-cell': `${Math.max(4, cell) * 2}px` } as CSSProperties;
  return (
    <div
      className={reducedMotion ? 'dither-skel is-static' : 'dither-skel'}
      aria-hidden="true"
      style={style}
    >
      <span className="dither-skel-field" />
    </div>
  );
}

// Same 1.5px stroke family as the rest of the chrome, drawn one step larger
// (24px) because it leads the empty stage rather than sitting inline. The
// intake icon is the upload arrow (the action), the clear icon a trash can
// (the current image is discarded, not the whole panel).
function UploadIcon() {
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M12 15V3.6M7.7 7.9 12 3.6l4.3 4.3" />
      <path d="M4.2 16.2v2.8a1.2 1.2 0 0 0 1.2 1.2h13.2a1.2 1.2 0 0 0 1.2-1.2v-2.8" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M2.5 4.5h11" />
      <path d="M6.5 4.5v-1a1 1 0 0 1 1-1h1a1 1 0 0 1 1 1v1" />
      <path d="M4.3 4.5l.6 8.3a1 1 0 0 0 1 .9h4.2a1 1 0 0 0 1-.9l.6-8.3" />
    </svg>
  );
}

function Preview({
  frame,
  cell,
  palette,
  algorithm,
  mode = 'dither',
  asciiRamp,
  asciiColour,
  asciiInvert = false,
  showOriginal = false,
  originalData = null,
  onToggleOriginal,
  error,
  isConverting = false,
  isReconverting = false,
  isLoadingImage = false,
  convertPhase = null,
  convertProgress = null,
  hasImage = false,
  onFile,
  onSample,
  onClear,
}: PreviewProps) {
  const { t } = useTranslation();
  // Pending model: an additive bar + pill (canvas branch) or a phase-aware
  // skeleton label (no-frame branch) shows whenever work is in flight.
  // `convertPhase` is the finest signal and wins; isConverting/isReconverting
  // keep covering the debounce window before a run starts.
  const pendingPhase: 'decode' | 'prepare' | 'convert' | null = isLoadingImage
    ? 'decode'
    : (convertPhase ?? (isConverting || isReconverting ? 'convert' : null));
  // Determinate only with worker progress: the sync backend stays silent, so
  // a progress-less conversion renders as indeterminate.
  let percent: number | null = null;
  if (pendingPhase === 'convert' && convertProgress && convertProgress.total > 0) {
    percent = Math.min(
      100,
      Math.max(0, Math.round((convertProgress.done / convertProgress.total) * 100)),
    );
  }
  const phaseLabel =
    pendingPhase === 'decode'
      ? t('editor:status.loadingImage')
      : pendingPhase === 'prepare'
        ? t('editor:status.applying')
        : t('editor:status.converting');
  const skeletonLabel = pendingPhase === 'convert' ? t('editor:preview.loading') : phaseLabel;
  const percentLabel = percent === null ? null : t('editor:progress.percent', { value: percent });
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // Intake: one native file input is the single control behind every entry
  // path (chooser click, keyboard, drop). It stays mounted so the picker can
  // be reopened at any time; tabIndex -1 + aria-hidden keep it out of the tab
  // order and the a11y tree - the chooser button is the accessible control.
  const fileInputRef = useRef<HTMLInputElement>(null);
  // The whole panel is the drop target. dragenter/dragleave fire per element
  // as the cursor crosses child nodes, so a naive boolean flickers the overlay
  // while the drag moves over the canvas; a depth counter keeps it stable
  // until the drag really leaves the panel.
  const [isDropActive, setIsDropActive] = useState(false);
  const dragDepth = useRef(0);

  const openFilePicker = (): void => {
    fileInputRef.current?.click();
  };

  const takeFile = (files: FileList | null): void => {
    const file = files?.[0];
    if (file) onFile?.(file);
  };

  // Clipboard paste (Ctrl/Cmd+V): reuses the chooser/drop onFile path when the
  // browser exposes image data via clipboardData. Keyboard-reachable: focusing
  // the chooser button (or any element inside the panel) and pasting bubbles
  // here. Non-image clipboard content is ignored; App surfaces unsupported vs
  // decode errors distinctly. No bytes persist; settings-only via persist.ts.
  const takeClipboard = (clipboard: DataTransfer | null | undefined): void => {
    if (!clipboard) return;
    const files = clipboard.files;
    if (files && files.length > 0) {
      takeFile(files);
      return;
    }
    const items = (clipboard as DataTransfer).items;
    if (!items) return;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item && item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) onFile?.(file);
        return;
      }
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLElement>): void => {
    takeClipboard(event.clipboardData);
  };

  const handleDragOver = (event: DragEvent<HTMLElement>): void => {
    // Required for drop: without preventDefault the browser refuses the drop.
    event.preventDefault();
    setIsDropActive(true);
  };

  const handleDragLeave = (): void => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setIsDropActive(false);
  };

  const handleDrop = (event: DragEvent<HTMLElement>): void => {
    event.preventDefault();
    dragDepth.current = 0;
    setIsDropActive(false);
    takeFile(event.dataTransfer.files);
  };
  const rasterRef = useRef<{
    frame: ConvertFrame;
    palette: PaletteId;
    canvas: HTMLCanvasElement;
  } | null>(null);
  const rasterFor = (target: ConvertFrame, paletteId: PaletteId): HTMLCanvasElement => {
    const cached = rasterRef.current;
    if (cached && cached.frame === target && cached.palette === paletteId) {
      return cached.canvas;
    }
    const canvas = buildRaster(target, paletteId);
    rasterRef.current = { frame: target, palette: paletteId, canvas };
    return canvas;
  };
  const originalRasterRef = useRef<{ data: ImageData; canvas: HTMLCanvasElement } | null>(null);
  const originalRasterFor = (data: ImageData): HTMLCanvasElement => {
    const cached = originalRasterRef.current;
    if (cached && cached.data === data) return cached.canvas;
    const canvas = document.createElement('canvas');
    canvas.width = data.width;
    canvas.height = data.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2d context unavailable');
    ctx.putImageData(data, 0, 0);
    originalRasterRef.current = { data, canvas };
    return canvas;
  };
  const firstPaintRef = useRef(true);
  // Repaint budget state (see the paint effect below): timestamp of the last
  // committed paint and the frame identity actually rendered last. Tracking the
  // painted frame (not the previous effect run) keeps the decision idempotent
  // under StrictMode's double-invoked effects.
  const lastPaintAtRef = useRef(0);
  const paintedFrameRef = useRef<ConvertFrame | null>(null);
  // Display signature actually rendered last: the repaint budget uses it to
  // tell a display-only change (pixel size - absent from the conversion key)
  // from a new raster. Display-only changes repaint immediately on a drag.
  const paintedDisplayRef = useRef<string | null>(null);
  // Contain-fit: the canvas keeps its intrinsic pixels × scale raster, but a
  // wrapper scales the whole document down so it always fits the stage on BOTH
  // axes. The column auto-fit only budgets width; this is what removes the
  // vertical scrollbar for tall/portrait outputs. stageRef measures the scroll
  // content box, docSizeRef holds the painted document size.
  const stageRef = useRef<HTMLDivElement | null>(null);
  const docSizeRef = useRef<{ width: number; height: number } | null>(null);
  const [fit, setFit] = useState<{ width: number; height: number; scale: number } | null>(null);

  const syncFit = useCallback((): number => {
    const stage = stageRef.current;
    const doc = docSizeRef.current;
    if (!stage || !doc) return 1;
    const style = window.getComputedStyle(stage);
    const px = (value: string): number => {
      const parsed = Number.parseFloat(value);
      return Number.isFinite(parsed) ? parsed : 0;
    };
    const availableWidth = stage.clientWidth - px(style.paddingLeft) - px(style.paddingRight);
    const availableHeight = stage.clientHeight - px(style.paddingTop) - px(style.paddingBottom);
    const scale = fitScale(availableWidth, availableHeight, doc.width, doc.height);
    setFit((previous) =>
      previous &&
      previous.width === doc.width &&
      previous.height === doc.height &&
      Math.abs(previous.scale - scale) < 0.001
        ? previous
        : { width: doc.width, height: doc.height, scale },
    );
    return scale;
  }, []);

  // Nearest-neighbour keeps dots square at 1:1 and above; once the document is
  // larger than the stage the browser must average (bilinear) or the preview
  // would drop dots and misrepresent the tone.
  const applyRenderingMode = useCallback(
    (scale: number): void => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      // Glyphs are smooth text at any fit; pixelated is only for dot rasters.
      canvas.style.imageRendering = mode === 'ascii' || scale < 0.999 ? 'auto' : 'pixelated';
    },
    [mode],
  );

  // Re-fit whenever the stage changes size (sidebar toggle, window resize,
  // orientation change). The observer measures the live content box, so the
  // scaled wrapper can never spill into a scrollbar.
  useEffect(() => {
    if (!frame) return;
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => applyRenderingMode(syncFit()));
    observer.observe(stage);
    applyRenderingMode(syncFit());
    return () => observer.disconnect();
  }, [frame, syncFit, applyRenderingMode]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !frame) return;

    // Display-only input: the pixel size never changes the indices, so it
    // stays out of the conversion key and only needs a repaint.
    const displaySignature = [
      mode,
      cell,
      asciiRamp ?? 'classic',
      asciiColour ?? 'cell',
      asciiInvert,
      showOriginal ? 'orig' : 'proc',
      originalData ? originalData.width + 'x' + originalData.height : '',
    ].join(':');

    // ASCII repaint: glyphs from the same frame indices. Character cells are
    // 8x16 base units scaled by the zoom (cell) and capped like the raster
    // path (16MP / edge budget) so a 320-col grid never allocates absurdly.
    const paintAsciiFrame = (): void => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const requestedDpr = Math.min(
        Math.max(typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1, 1),
        MAX_DEVICE_PIXEL_RATIO,
      );
      const baseW = 8;
      const baseH = 16;
      const maxScale = Math.min(
        Math.floor(
          Math.sqrt(
            MAX_PREVIEW_CANVAS_PIXELS / Math.max(1, frame.width * frame.height * baseW * baseH),
          ),
        ) || 1,
        Math.floor(
          (MAX_PREVIEW_CANVAS_EDGE - 1) / Math.max(frame.width * baseW, frame.height * baseH),
        ) || 1,
      );
      // ASCII ignores the pixel-size zoom (its slider is hidden there):
      // the stage fit owns display size, so the backing store tracks DPR
      // only and a leftover cell=4 from Pixel mode cannot inflate it.
      const scale = Math.max(1, Math.min(Math.round(requestedDpr), Math.max(1, maxScale)));
      const cellW = baseW * scale;
      const cellH = baseH * scale;
      const targetW = frame.width * cellW;
      const targetH = frame.height * cellH;
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const cssWidth = frame.width * baseW;
      const cssHeight = frame.height * baseH;
      canvas.style.width = cssWidth + 'px';
      canvas.style.height = cssHeight + 'px';
      docSizeRef.current = { width: cssWidth, height: cssHeight };
      syncFit();
      canvas.style.imageRendering = 'auto';
      paintAscii(ctx, frame, palette, {
        ramp: asciiRamp ?? 'classic',
        colour: asciiColour ?? 'cell',
        invert: asciiInvert,
        cellW,
        cellH,
      });
    };

    const paint = (): void => {
      assertOutputPixelBudget(frame.width, frame.height);
      paintedDisplayRef.current = displaySignature;
      if (mode === 'ascii') {
        paintAsciiFrame();
        return;
      }
      const raster = rasterFor(frame, palette);
      const originalCanvas = showOriginal && originalData ? originalRasterFor(originalData) : null;
      const sourceCanvas = originalCanvas ?? raster;
      const requestedDpr = Math.min(
        Math.max(typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1, 1),
        MAX_DEVICE_PIXEL_RATIO,
      );
      // Integer device pixels per output pixel keeps every dither cell a crisp
      // square (no resampling); the CSS size is derived back through dpr so the
      // document keeps its logical dimensions.
      const areaCap = Math.floor(
        Math.sqrt(MAX_PREVIEW_CANVAS_PIXELS / Math.max(1, frame.width * frame.height)),
      );
      const edgeCap = Math.floor(
        (MAX_PREVIEW_CANVAS_EDGE - 1) / Math.max(frame.width, frame.height),
      );
      const deviceScale = Math.max(1, Math.min(Math.round(cell * requestedDpr), areaCap, edgeCap));
      const targetW = frame.width * deviceScale;
      const targetH = frame.height * deviceScale;
      // Resizing resets context state: only pay when dims actually change.
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      // The CSS box is the requested document size (dots × pixel size); the
      // backing may be smaller when the per-canvas budget caps the device
      // scale, and `image-rendering` decides how that maps to the screen.
      const cssWidth = frame.width * cell;
      const cssHeight = frame.height * cell;
      canvas.style.width = `${cssWidth}px`;
      canvas.style.height = `${cssHeight}px`;
      docSizeRef.current = { width: cssWidth, height: cssHeight };
      const displayScale = syncFit();
      applyRenderingMode(displayScale);
      ctx.imageSmoothingEnabled = originalCanvas !== null;
      ctx.drawImage(sourceCanvas, 0, 0, targetW, targetH);
      if (originalCanvas !== null) canvas.style.imageRendering = 'auto';
      // GPU-only frame crossfade (opacity + 2px blur mask) composited off
      // the main thread. Reduced-motion gate: instant swap, never animated.
      if (typeof canvas.animate === 'function' && !prefersReducedMotion()) {
        if (firstPaintRef.current) {
          firstPaintRef.current = false;
        } else {
          canvas.animate(
            [
              { opacity: '0.4', filter: 'blur(2px)' },
              { opacity: '1', filter: 'blur(0px)' },
            ],
            { duration: 220, easing: EASE_ENTER },
          );
        }
      }
    };

    // Reduced-motion gate: instant swap, never a transition.
    if (prefersReducedMotion()) {
      paint();
      return;
    }

    // Repaint budget. A new frame is the only paint input that arrives on the
    // conversion cadence, so it is the one worth budgeting to it: the first
    // frame after an idle window paints on the next animation frame (leading
    // edge), frames landing inside that window coalesce, and a trailing paint
    // is always scheduled so the settled frame is never dropped.
    const frameChanged = paintedFrameRef.current !== frame;
    const displayChanged = paintedDisplayRef.current !== displaySignature;

    if (!frameChanged && displayChanged) {
      // Display-only direct manipulations (pixel size) are absent from the
      // conversion key: they repaint the current frame on the next animation
      // frame and stay 1:1 with the drag.
      const localRaf = requestAnimationFrame(paint);
      return () => cancelAnimationFrame(localRaf);
    }

    const commit = (): void => {
      paintedFrameRef.current = frame;
      lastPaintAtRef.current = Date.now();
      paint();
    };
    const elapsed = Date.now() - lastPaintAtRef.current;
    let raf: number | null = null;
    let trailing: ReturnType<typeof setTimeout> | null = null;
    if (frameChanged && elapsed >= CONVERSION_DEBOUNCE_MS) {
      raf = requestAnimationFrame(commit);
    } else {
      const delay = frameChanged ? CONVERSION_DEBOUNCE_MS - elapsed : CONVERSION_DEBOUNCE_MS;
      trailing = setTimeout(
        () => {
          raf = requestAnimationFrame(commit);
        },
        Math.max(0, delay),
      );
    }
    return () => {
      if (raf !== null) cancelAnimationFrame(raf);
      if (trailing !== null) clearTimeout(trailing);
    };
  }, [
    frame,
    cell,
    palette,
    mode,
    asciiRamp,
    asciiColour,
    asciiInvert,
    showOriginal,
    originalData,
    syncFit,
    applyRenderingMode,
  ]);

  // Intake surface for the no-frame states: the panel-level drop handlers
  // cover the whole stage, and the chooser is the click/keyboard path. The
  // privacy note lives here now that the sidebar no longer owns intake.
  const intake = (
    <>
      {error ? (
        <p className="notice" role="alert" data-testid="preview-error">
          {error}
        </p>
      ) : null}
      <button
        type="button"
        className="dropzone preview-chooser"
        onClick={openFilePicker}
        aria-label={t('editor:upload.browse')}
      >
        <UploadIcon />
        <span className="preview-chooser-label">{t('editor:upload.browse')}</span>
        <span className="dropzone-hint">{t('editor:upload.dropHint')}</span>
      </button>
      {onSample ? (
        <button type="button" className="button button-secondary preview-sample" onClick={onSample}>
          {t('editor:upload.sample')}
        </button>
      ) : null}
      <p className="privacy-note">{t('editor:upload.hint')}</p>
    </>
  );

  return (
    <section
      className="panel preview-panel"
      aria-labelledby="preview-heading"
      aria-busy={isReconverting ? true : undefined}
      data-drop-active={isDropActive ? 'true' : 'false'}
      onDragEnter={() => {
        dragDepth.current += 1;
        setIsDropActive(true);
      }}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onPaste={handlePaste}
    >
      {pendingPhase ? (
        // Additive pending bar pinned to the panel's top edge: 2px, always
        // over the top hairline, never over the art. Determinate progress is
        // a transform-only scaleX (no layout property animates); decode/
        // prepare/sync conversions slide as an indeterminate segment.
        <div
          className={`preview-progress${percent === null ? ' is-indeterminate' : ' is-determinate'}`}
          role="progressbar"
          aria-label={phaseLabel}
          {...(percent === null
            ? {}
            : { 'aria-valuenow': percent, 'aria-valuemin': 0, 'aria-valuemax': 100 })}
          data-testid="preview-progress"
        >
          <span
            className="preview-progress-fill"
            style={percent === null ? undefined : { transform: `scaleX(${percent / 100})` }}
          />
        </div>
      ) : null}
      <div className="preview-head">
        <h2 id="preview-heading" className="eyebrow">
          {t('editor:preview.heading')}
        </h2>
        {frame && pendingPhase ? (
          // Pending pill: dot + phase label, percent appended only when the
          // worker reports it. aria-hidden on purpose - the statusbar and the
          // debounced live region own the announcements, so percent churn
          // never reaches a screen reader.
          <span className="preview-pending" data-testid="preview-pending" aria-hidden="true">
            <span className="preview-pending-dot" />
            {phaseLabel}
            {percentLabel ? ` · ${percentLabel}` : ''}
          </span>
        ) : null}
        {frame && fit && fit.scale < 0.999 ? (
          // Contain-fit readout: the document is scaled down to stay inside
          // the stage on both axes. Shown only when scaling is active.
          <span className="preview-fit" data-testid="preview-fit">
            {t('editor:preview.fit', { value: Math.round(fit.scale * 100) })}
          </span>
        ) : null}
        {frame && mode !== 'ascii' ? (
          <button
            type="button"
            className="button button-secondary preview-original"
            aria-pressed={showOriginal}
            onClick={onToggleOriginal}
          >
            {t(showOriginal ? 'editor:preview.viewProcessed' : 'editor:preview.viewOriginal')}
          </button>
        ) : null}
        {hasImage ? (
          <button
            type="button"
            className="button button-secondary preview-clear"
            onClick={onClear}
            aria-label={t('editor:upload.clear')}
            title={t('editor:upload.clear')}
          >
            <TrashIcon />
            <span className="button-label">{t('editor:upload.clear')}</span>
          </button>
        ) : null}
      </div>
      {frame && error ? (
        <p className="notice preview-error" role="alert" data-testid="preview-error">
          {error}
        </p>
      ) : null}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="visually-hidden"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          takeFile(event.target.files);
          event.target.value = '';
        }}
      />
      {isDropActive && (frame || isConverting) ? (
        // Pointer-only feedback: drop is not keyboard-reachable, and the
        // chooser/clear buttons already cover the accessible path.
        <div className="preview-drop-overlay" aria-hidden="true">
          {t('editor:upload.dropNow')}
        </div>
      ) : null}
      {frame ? (
        // The previous frame stays fully visible and unobstructed while work
        // is in flight: the pending layer is additive (top bar + head pill),
        // never an overlay, dim, or skeleton swap over the art.
        <div className="preview-scroll" ref={stageRef}>
          {/* Contain-fit wrapper: the wrapper owns the on-screen box (already
              scaled) while the canvas keeps its painted raster size. */}
          <div
            className="preview-doc"
            style={
              fit ? { width: fit.width * fit.scale, height: fit.height * fit.scale } : undefined
            }
          >
            <canvas
              ref={canvasRef}
              className="preview-canvas"
              role="img"
              aria-label={
                showOriginal && originalData
                  ? t('editor:preview.originalLabel', {
                      cols: originalData.width,
                      rows: originalData.height,
                    })
                  : mode === 'ascii'
                    ? t('editor:preview.asciiLabel', { cols: frame.width, rows: frame.height })
                    : mode === 'pixel'
                      ? t('editor:preview.pixelLabel', { cols: frame.width, rows: frame.height })
                      : t('editor:preview.canvasLabel', {
                          cols: frame.width,
                          rows: frame.height,
                          algorithm: t(`editor:algorithms.${algorithm}`),
                        })
              }
              data-testid="dither-canvas"
              style={{ transform: `scale(${fit?.scale ?? 1})` }}
            />
          </div>
        </div>
      ) : !error && pendingPhase ? (
        <div
          className="preview-scroll is-loading"
          role="status"
          aria-busy="true"
          aria-label={skeletonLabel}
          data-testid="preview-skeleton"
        >
          <p className="preview-skeleton-label">
            <span className="preview-skeleton-dot" aria-hidden="true" />
            {skeletonLabel}
            {percentLabel ? ` · ${percentLabel}` : ''}
          </p>
          <DitherSkeleton cell={cell} />
        </div>
      ) : (
        <div className="preview-intake">{intake}</div>
      )}
    </section>
  );
}

export default memo(Preview);
