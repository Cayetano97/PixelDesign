// App: state owner. Owns the bitmap, settings, and latest frame; pixel loops
// run in the module Worker via ConvertClient (latest-wins); Preview paints the
// dithered raster; Export reads the latest frame; persist.ts stores settings
// only (debounced).
// Shell: full-bleed docked frame (Photoshop family) - menu bar, maximized
// recessed stage (preview + export strip), options dock on the right rail,
// status bar. The page never scrolls; only the dock column and the preview
// stage scroll internally.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Controls from './components/Controls';
import Export from './components/Export';
import LocaleSwitcher from './components/LocaleSwitcher';
import Preview from './components/Preview';
import type { Locale, Settings } from './types';
import { type ConvertFrame, isDitherAlgorithm, isEdgeKind } from './lib/dither';
import { isPaletteId } from './lib/palette';
import {
  computeEditedRows,
  computeEditedSize,
  editedBitmapToImageData,
  editsKey,
  isDefaultEdits,
  sanitizeEdits,
  type ImageEdits,
} from './lib/edits';
import {
  createSyncBackend,
  createWorkerBackend,
  ConvertClient,
  type BackendHandle,
  type ConvertBackend,
} from './lib/convertClient';
import {
  bitmapToImageData,
  isAnimatedCandidate,
  isPixelBufferDetached,
  loadImageFile,
  type LoadedImage,
} from './lib/images';
import { fitCols, fitZoom } from './lib/fit';
import { clampCell, clampCols, isWithinOutputPixelBudget, MAX_COLS } from './lib/limits';
import { clampColors, isColorPalette, levelCountOf } from './lib/palette';
import { FALLBACK_CUSTOM, paletteBytes, parseHexPalette } from './lib/customPalette';
import { createSampleFile } from './lib/sample';
import { mergeShareParams, serializeShareParams } from './lib/share';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from './lib/persist';
import { ANNOUNCE_SETTLE_MS, CONVERSION_DEBOUNCE_MS, FIT_DEBOUNCE_MS } from './lib/timing';
import {
  clampAsciiCols,
  effectiveAlgorithm,
  effectiveCols,
  effectiveEdge,
  effectiveRows,
  isAsciiRampId,
  isRenderMode,
  modeOf,
} from './lib/modes';

interface AppProps {
  // Injectable for tests; production defaults to Worker with sync fallback.
  createBackend?: () => BackendHandle;
}

type AppErrorKey =
  'editor:upload.empty' | 'errors:convertFail' | 'errors:unsupportedFormat' | 'errors:outputLimit';

interface AppError {
  messageKey: AppErrorKey;
  statusKey: AppErrorKey;
}

function defaultBackend(): BackendHandle {
  try {
    return createWorkerBackend();
  } catch {
    const backend = createSyncBackend();
    return { backend, dispose: () => undefined };
  }
}

// One paint window before the synchronous readback: the double rAF lets the
// browser composite the pending state (pill/bar/skeleton) before the main
// thread blocks on the pixel readback + edits/tonal application. A timer
// races the frames so a starved or paused rAF (background/headless tab) can
// never gate the conversion: whichever wins, the run resumes once.
const PAINT_YIELD_FALLBACK_MS = 200;

function afterNextPaint(): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const fallback = setTimeout(finish, PAINT_YIELD_FALLBACK_MS);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          clearTimeout(fallback);
          finish();
        });
      });
    } else {
      clearTimeout(fallback);
      finish();
    }
  });
}

// Panel icon: a frame with its right rail marked, the region the toggle
// shows/hides. Same 1.5px stroke family as the other chrome icons.
function PanelIcon() {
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
      <rect x="2.5" y="3" width="11" height="10" rx="1.5" />
      <path d="M10.5 3v10" />
    </svg>
  );
}

// Slider drags coalesce into one conversion per shared conversion window,
// always with the newest settings (latest-wins enforced by ConvertClient ids).
// The initial convert stays fast: the wait is measured against the last run,
// so the first pass schedules immediately (wait 0). The window constant lives
// in lib/timing so Preview budgets its repaints against the same cadence.
// Persistence debounce: slider drags save once, not once per tick.
const SETTINGS_SAVE_MS = 200;

export default function App({ createBackend = defaultBackend }: AppProps) {
  const { t, i18n } = useTranslation();
  const [settings, setSettings] = useState<Settings>(() => {
    const persisted = loadSettings();
    // Shareable URL state wins over the persisted session (deep link).
    return typeof window === 'undefined'
      ? persisted
      : mergeShareParams(persisted, window.location.search);
  });
  const [image, setImage] = useState<LoadedImage | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [frame, setFrame] = useState<ConvertFrame | null>(null);
  const [frameSource, setFrameSource] = useState<{ image: LoadedImage; key: string } | null>(null);
  const [downscaled, setDownscaled] = useState<{ width: number; height: number } | null>(null);
  const [animatedNotice, setAnimatedNotice] = useState(false);
  const [showClampedNote, setShowClampedNote] = useState(false);
  // Options dock visibility: session-only UI state (never persisted), open by
  // default. The aside stays mounted while hidden so Collapsible state
  // survives the toggle; `hidden` removes it from the a11y tree.
  const [optionsOpen, setOptionsOpen] = useState(true);
  // View-original: session-only compare. The sampled original is computed
  // lazily at a capped 1024px (display only), never in the conversion path.
  const [showOriginal, setShowOriginal] = useState(false);
  const [originalPreview, setOriginalPreview] = useState<{ key: string; data: ImageData } | null>(
    null,
  );
  const originalKeyRef = useRef<string | null>(null);
  const [status, setStatus] = useState<string>(t('editor:status.noImage'));
  const [appError, setAppError] = useState<AppError | null>(null);
  // Error generation: a late conversion that started BEFORE a newer error must
  // not clear it. Every raised error bumps the counter; a successful frame only
  // clears the error it did not race.
  const errorSeqRef = useRef(0);
  const raiseError = useCallback((next: AppError | null) => {
    if (next) errorSeqRef.current += 1;
    setAppError(next);
  }, []);
  const [isLoadingImage, setIsLoadingImage] = useState(false);
  const convertError = appError ? t(appError.messageKey) : null;
  // Accessible announcements lag the visible status on purpose. A reconvert
  // republishes the status once per conversion window; a live region bound to
  // every update would announce on each tick (an SR storm during drags). The
  // statusbar keeps updating live; only the announcement waits for the churn
  // to settle. Errors surface immediately through their own role="alert".
  const [announcedStatus, setAnnouncedStatus] = useState(status);
  // Reconvert signal: true while a settings change converts over an existing
  // frame. Kept separate from the initial-only isConverting so the old canvas
  // stays visible (no skeleton swap, no flicker on 150ms ticks).
  const [isReconverting, setIsReconverting] = useState(false);
  // Target density announced while pending (cols x rows of the in-flight
  // request); cleared when the frame lands or the request fails.
  const [pendingTarget, setPendingTarget] = useState<{ cols: number; rows: number } | null>(null);
  // Phase of the in-flight work on the newest run: 'prepare' covers the paint
  // yield + synchronous readback + edits/tonal application, 'convert' covers
  // the worker/sync sweep. null between runs and always after
  // settle/error/supersede/clear, so no stale pending state can survive.
  const [convertPhase, setConvertPhase] = useState<'prepare' | 'convert' | null>(null);
  // Latest T1 worker progress for the in-flight conversion. null means
  // indeterminate: the sync backend never emits progress.
  const [convertProgress, setConvertProgress] = useState<{ done: number; total: number } | null>(
    null,
  );

  const clientRef = useRef<ConvertClient | null>(null);
  const handleRef = useRef<BackendHandle | null>(null);
  // Lazily created only if the Worker backend fails at request time, so an
  // upload always yields a frame instead of a silent empty preview.
  const syncFallbackRef = useRef<ConvertBackend | null>(null);
  // Backend factory captured once (a ref, not a dep): tests inject an inline
  // closure, and re-creating the backend on every render would reset
  // ConvertClient's latest-wins state while a request is in flight.
  const createBackendRef = useRef(createBackend);
  // The effect owns BOTH halves of the lifecycle. Guarding creation with a ref
  // (the pattern this replaced) survives the StrictMode simulated remount,
  // because refs and state are kept across it: the cleanup below terminates
  // the worker while the guard suppresses the second creation, leaving
  // clientRef attached to a dead worker for the rest of the session. Nothing
  // reports it either - terminate() fires no event and postMessage silently
  // drops on a disentangled port - so every request would stall until
  // WORKER_TIMEOUT_MS. Symmetric setup/cleanup makes the dev double-invoke
  // harmless: dispose A, create B, exactly one worker stays alive.
  useEffect(() => {
    const handle = createBackendRef.current();
    handleRef.current = handle;
    clientRef.current = new ConvertClient(handle.backend);
    return () => {
      handleRef.current = null;
      clientRef.current = null;
      handle.dispose();
    };
  }, []);

  // Load generations prevent a slower earlier decode from replacing a newer
  // selection. A late result is closed immediately instead of being retained.
  const imageLoadRequestRef = useRef(0);
  // Bitmap lifetime: replacing/clearing closes the previous bitmap inline;
  // unmount also invalidates pending loads and closes the live bitmap.
  const imageRef = useRef<LoadedImage | null>(null);
  useEffect(
    () => () => {
      imageLoadRequestRef.current += 1;
      imageRef.current?.bitmap.close();
      imageRef.current = null;
    },
    [],
  );

  // Viewport-fit: observes main.viewport; cols and the zoom (cell) auto-fit
  // on load + resize, each until the user moves that slider manually (both
  // re-arm on the next image load). A manual cell keeps its zoom while cols
  // keep fitting; a manual cols move suspends the whole fit.
  const viewportRef = useRef<HTMLElement | null>(null);
  const colsManualRef = useRef(false);
  const cellManualRef = useRef(false);

  const lastRunRef = useRef(0);
  // Conversion scheduler state, deliberately OUTSIDE the conversion effect's
  // cleanup (see the leading-edge note on that effect). The timer is armed
  // once per window and only the run body is swapped for the newest one, so a
  // drag converts once per CONVERSION_DEBOUNCE_MS, the last settings of a drag
  // still land, and the pending phase/progress state is no longer torn down on
  // every intermediate tick.
  const runTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRunRef = useRef<(() => void) | null>(null);
  // Pixel-proxy cache keyed by bitmap identity + target raster + edit key.
  // Each conversion reads a small cols x rows proxy (one sample per output
  // pixel, ~200KB) instead of the full-res bitmap, so the main-thread drawImage
  // + getImageData is 10-50x cheaper. Transfer neutering is intentionally left
  // as-is: a cache-miss re-read of the small proxy is ~1ms and irrelevant,
  // while zero-copy keeps each tick allocation-free. The sync-fallback path
  // (no transfer) still hits this cache on identical density. The edit key
  // invalidates the cache on any edit change (a brightness-only change keeps
  // the same cols/rows but must not reuse the pre-edit proxy).
  const pixelsCacheRef = useRef<{
    source: ImageBitmap;
    cols: number;
    rows: number;
    editKey: string;
    pixels: ImageData;
  } | null>(null);

  // Locale + persistence side effects. The static index.html ships English
  // title/description as the pre-hydration fallback; once React owns the
  // document, both follow the active locale so the tab never stays in the
  // previous language after a switch. getFixedT reads the target locale
  // directly because changeLanguage resolves asynchronously.
  useEffect(() => {
    void i18n.changeLanguage(settings.locale);
    document.documentElement.lang = settings.locale;
    const tr = i18n.getFixedT(settings.locale);
    document.title = tr('common:pageTitle');
    document
      .querySelector('meta[name="description"]')
      ?.setAttribute('content', tr('common:metaDescription'));
  }, [settings.locale, i18n]);
  // Original-preview cache: keyed by bitmap size + edits (resolution and
  // mode are display concerns here, the paint stretches it to the frame).
  useEffect(() => {
    if (!image) {
      originalKeyRef.current = null;
      setOriginalPreview(null);
      return;
    }
    if (!showOriginal) return;
    const key = `${image.width}x${image.height}:${editsKey(settingsRef.current.edits)}`;
    if (originalKeyRef.current === key) return;
    originalKeyRef.current = key;
    try {
      const edits = settingsRef.current.edits;
      const edited = computeEditedSize(image.width, image.height, edits);
      const cols = Math.min(1024, clampCols(edited.width).value);
      const rows = computeEditedRows(edited.width, edited.height, cols);
      const data = isDefaultEdits(edits)
        ? bitmapToImageData(image.bitmap, { cols, rows })
        : editedBitmapToImageData(image.bitmap, cols, edits);
      setOriginalPreview({ key, data });
    } catch {
      setOriginalPreview(null);
    }
  }, [showOriginal, image, settings.edits]);

  // Shareable URL sync: replaceState (never navigation), debounced like the
  // settings save so a slider drag writes once, not per tick.
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        const qs = serializeShareParams(settingsRef.current);
        const url = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
        window.history.replaceState(null, '', url);
      } catch {
        // Sandboxed frames may deny history writes; editing still works.
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [settings]);

  // P2: debounced settings save; rapid slider input coalesces into one write.
  useEffect(() => {
    const timer = setTimeout(() => saveSettings(settings), SETTINGS_SAVE_MS);
    return () => clearTimeout(timer);
  }, [settings]);

  // Announce only the settled status: every status change restarts the timer,
  // so rapid reconvert updates produce a single announcement once the drag
  // stops instead of one per tick.
  useEffect(() => {
    const timer = setTimeout(() => setAnnouncedStatus(status), ANNOUNCE_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [status]);

  // Skeleton window: image in memory, no frame yet, no error surfaced.
  const isConverting = image !== null && frame === null && convertError === null;

  // Stable refs so the conversion effect depends only on [image,
  // conversionKey]: locale/i18n churn must not reconvert pixels. Declared
  // before handleFile so applyAutoFit (and its consumers) close over them
  // without use-before-init or exhaustive-deps violations.
  const tRef = useRef(t);
  tRef.current = t;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  // Frame identity for the conversion effect without adding frame to its
  // deps (that would retrigger conversion on every landed frame).
  const frameRef = useRef(frame);
  frameRef.current = frame;

  // Auto-fit the stage: the raster never drops below the edited source width
  // (width is resolution, so shrinking it to the viewport would hide dots the
  // export should keep), and the stage fit raises it further when the viewport
  // is wider. Once the column fit saturates at MAX_COLS the display zoom (cell)
  // takes over. Writes settings directly (not through handleSettingsChange) so
  // the fit never sets the manual flags and never raises the clamp note.
  const applyAutoFit = useCallback(() => {
    const current = settingsRef.current;
    // ASCII has its own character grid: stage fit must never rewiden it.
    if (modeOf(current) === 'ascii') return;
    const loaded = imageRef.current;
    const el = viewportRef.current;
    const width = el?.clientWidth ?? 0;
    const edited = loaded ? computeEditedSize(loaded.width, loaded.height, current.edits) : null;
    // Native floor: the source's own width (clamped into the control window).
    const floor = clampCols(edited ? edited.width : current.cols).value;
    if (cellManualRef.current) {
      const cols = clampCols(Math.max(fitCols(width, current.cell) ?? floor, floor)).value;
      if (cols === current.cols) return;
      setSettings((prev) => ({ ...prev, cols }));
      return;
    }
    const fitted = fitZoom(width, current.cell, floor) ?? { cols: floor, cell: current.cell };
    if (fitted.cols === current.cols && fitted.cell === current.cell) return;
    // One write, one conversion: cols drives the key, cell repaints.
    setSettings((prev) => ({ ...prev, cols: fitted.cols, cell: fitted.cell }));
  }, []);

  // Stage-width observer: refit while the user hasn't taken over cols and an
  // image is loaded (applyAutoFit itself honors cellManualRef). jsdom has no
  // ResizeObserver - guard keeps unit tests green.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      if (colsManualRef.current || !imageRef.current) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (colsManualRef.current || !imageRef.current) return;
        applyAutoFit();
      }, FIT_DEBOUNCE_MS);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [applyAutoFit]);

  const handleFile = useCallback(
    async (file: File) => {
      const requestId = (imageLoadRequestRef.current += 1);
      if (!file.type.startsWith('image/')) {
        console.error('[upload] rejected non-image', file.type);
        setIsLoadingImage(false);
        setAnimatedNotice(false);
        raiseError({
          messageKey: 'errors:unsupportedFormat',
          statusKey: 'errors:unsupportedFormat',
        });
        setStatus(t('errors:unsupportedFormat'));
        return;
      }
      setIsLoadingImage(true);
      raiseError(null);
      setStatus(t('editor:status.loadingImage'));
      try {
        const loaded = await loadImageFile(file);
        if (requestId !== imageLoadRequestRef.current) {
          loaded.bitmap.close();
          return;
        }
        const previous = imageRef.current;
        // Invalidate old conversion completions before React commits the new
        // image state; the old frame remains visible but cannot become current.
        imageRef.current = loaded;
        pixelsCacheRef.current = null;
        if (previous?.bitmap !== loaded.bitmap) previous?.bitmap.close();
        // New image re-arms auto-fit: manual cols/cell from the previous
        // image expires, so the fresh fit may move both again.
        colsManualRef.current = false;
        cellManualRef.current = false;
        applyAutoFit();
        setImage(loaded);
        setFileName(file.name);
        setDownscaled(loaded.downscaled ? { width: loaded.width, height: loaded.height } : null);
        // First-frame notice: createImageBitmap yields a single still frame;
        // GIF/WebP candidates surface the browser-dependent limitation.
        setAnimatedNotice(isAnimatedCandidate(file));
        setIsLoadingImage(false);
        raiseError(null);
        setStatus(t('editor:upload.loaded', { name: file.name }));
      } catch (err) {
        if (requestId !== imageLoadRequestRef.current) return;
        console.error('[upload] loadImageFile failed', err);
        setIsLoadingImage(false);
        setAnimatedNotice(false);
        raiseError({ messageKey: 'errors:convertFail', statusKey: 'editor:upload.empty' });
        setStatus(t('editor:upload.empty'));
      }
    },
    [t, applyAutoFit],
  );

  // Stable onFile prop so the memoized Preview skips frame re-renders.
  const handleFileProp = useCallback(
    (file: File) => {
      void handleFile(file);
    },
    [handleFile],
  );

  // Built-in sample: procedural scene through the normal intake path.
  const handleSample = useCallback(() => {
    void createSampleFile()
      .then((file) => handleFile(file))
      .catch(() => {
        setStatus(t('errors:convertFail'));
      });
  }, [handleFile, t]);

  // Clear: invalidate pending loads, close the bitmap, and discard its frame
  // and pixel proxy immediately.
  const handleClear = useCallback(() => {
    imageLoadRequestRef.current += 1;
    const previous = imageRef.current;
    imageRef.current = null;
    previous?.bitmap.close();
    setImage(null);
    pixelsCacheRef.current = null;
    setFrame(null);
    setFrameSource(null);
    setFileName(null);
    setDownscaled(null);
    setAnimatedNotice(false);
    raiseError(null);
    setIsLoadingImage(false);
    setConvertPhase(null);
    setConvertProgress(null);
    setShowOriginal(false);
    setStatus(t('editor:status.noImage'));
  }, [t]);

  // The preview panel is the only drop target now. A file dropped anywhere
  // else on the chrome must not navigate the tab away to the raw image.
  useEffect(() => {
    const preventDefault = (event: DragEvent): void => event.preventDefault();
    window.addEventListener('dragover', preventDefault);
    window.addEventListener('drop', preventDefault);
    return () => {
      window.removeEventListener('dragover', preventDefault);
      window.removeEventListener('drop', preventDefault);
    };
  }, []);

  // P5: clamp verdicts are computed OUTSIDE the setSettings updater. Calling
  // setShowClampedNote inside the updater double-fires under StrictMode
  // (updaters must stay pure); here it runs once per user intent.
  // T5 commit path: every call here is ONE committed value - the slider
  // commits live per tick (coalesced by the 150ms trailing window below),
  // while numeric keystrokes stage as a text draft inside Controls and only
  // Enter/blur/preset reach this entry, so conversionKey changes once per
  // committed value and drafts never reconvert.
  const handleSettingsChange = useCallback(
    (patch: Partial<Settings>) => {
      let colsValue: number | undefined;
      let clampedNote: boolean | undefined;
      if (patch.cols !== undefined) {
        // Manual cols suspends auto-fit until the next image load.
        colsManualRef.current = true;
        const clamped = clampCols(patch.cols);
        colsValue = clamped.value;
        clampedNote = clamped.clamped;
      }
      let cellValue: number | undefined;
      if (patch.cell !== undefined) {
        // Manual cell: the user owns the zoom; auto-fit still moves cols.
        cellManualRef.current = true;
        cellValue = clampCell(patch.cell).value;
      }
      // Edits commit like any other pixel input (one conversionKey change per
      // commit); sanitized here so Controls can commit raw slider values.
      let editsValue: ImageEdits | undefined;
      if (patch.edits !== undefined) editsValue = sanitizeEdits(patch.edits);
      // Adaptive palette size: clamped into the documented 2..256 window so a
      // corrupt caller cannot request a one-colour palette.
      let colorsValue: number | undefined;
      if (patch.colors !== undefined) colorsValue = clampColors(patch.colors).value;
      // Unknown palette/algorithm/edge values coerce to the documented defaults
      // instead of reaching the worker.
      let paletteValue: Settings['palette'] | undefined;
      if (patch.palette !== undefined)
        paletteValue = isPaletteId(patch.palette) ? patch.palette : undefined;
      let algorithmValue: Settings['algorithm'] | undefined;
      if (patch.algorithm !== undefined) {
        algorithmValue = isDitherAlgorithm(patch.algorithm)
          ? patch.algorithm
          : DEFAULT_SETTINGS.algorithm;
      }
      let edgeValue: Settings['edge'] | undefined;
      if (patch.edge !== undefined) edgeValue = isEdgeKind(patch.edge) ? patch.edge : 'off';
      // Mode/asciiCols commit like cols: validated/clamped here so no caller
      // can push an unknown mode or an out-of-window character grid.
      let modeValue: Settings['mode'] | undefined;
      if (patch.mode !== undefined) modeValue = isRenderMode(patch.mode) ? patch.mode : undefined;
      let customHexValue: string | undefined;
      if (patch.customHex !== undefined) customHexValue = String(patch.customHex).slice(0, 8192);
      const asciiValue: Partial<Settings> = {};
      if (patch.asciiRamp !== undefined && isAsciiRampId(patch.asciiRamp))
        asciiValue.asciiRamp = patch.asciiRamp;
      if (patch.asciiColour !== undefined)
        asciiValue.asciiColour = patch.asciiColour === 'mono' ? 'mono' : 'cell';
      if (patch.asciiInvert !== undefined) asciiValue.asciiInvert = patch.asciiInvert === true;
      let asciiColsValue: number | undefined;
      if (patch.asciiCols !== undefined) asciiColsValue = clampAsciiCols(patch.asciiCols).value;
      if (clampedNote !== undefined) setShowClampedNote(clampedNote);
      // The committed value is built from the live ref (kept current every
      // render and updated synchronously here) so burst commits chain without
      // an impure updater - StrictMode-safe, latest-wins like ConvertClient.
      const prev = settingsRef.current;
      const next: Settings = {
        ...prev,
        ...(colsValue !== undefined ? { cols: colsValue } : {}),
        ...(cellValue !== undefined ? { cell: cellValue } : {}),
        ...(paletteValue !== undefined ? { palette: paletteValue } : {}),
        ...(colorsValue !== undefined ? { colors: colorsValue } : {}),
        ...(algorithmValue !== undefined ? { algorithm: algorithmValue } : {}),
        ...(edgeValue !== undefined ? { edge: edgeValue } : {}),
        ...(modeValue !== undefined ? { mode: modeValue } : {}),
        ...(asciiColsValue !== undefined ? { asciiCols: asciiColsValue } : {}),
        ...(customHexValue !== undefined ? { customHex: customHexValue } : {}),
        ...asciiValue,
        ...(patch.locale !== undefined ? { locale: patch.locale } : {}),
        ...(editsValue !== undefined ? { edits: editsValue } : {}),
      };
      settingsRef.current = next;
      setSettings(next);
      // Mode switch without an explicit width (e.g. Pixel -> Dither, or
      // ASCII -> Dither) must re-arm the stage fit: otherwise the previous
      // mode's grid (128 cols from Pixel) sticks as the manual width and the
      // preview/export stay at that density forever. Pixel's own switch
      // carries cols/cell in the patch and is excluded here.
      if (modeValue !== undefined && patch.cols === undefined) {
        colsManualRef.current = false;
        cellManualRef.current = false;
        applyAutoFit();
      }
    },
    [applyAutoFit],
  );

  const handleLocale = useCallback(
    (locale: Locale) => handleSettingsChange({ locale }),
    [handleSettingsChange],
  );

  const handleStatus = useCallback((message: string) => setStatus(message), []);

  // Memoized string key over every pixel input. A primitive (not an array)
  // so StrictMode / parent re-renders with identical settings keep the same
  // reference and never retrigger conversion. Pixel size is display-only on
  // purpose and MUST NOT be in this key: it never changes the indices, so
  // including it would fire a pointless worker run on every slider drag.
  // Preview repaints from the current frame on [frame, cell] instead. Edits
  // (crop, rotate, flip, aspect, tonal, background) change sampled pixels, so
  // they key here; default edits key to ''. Palette changes the level count
  // and the painted colours, algorithm changes the quantisation, so both key
  // here too.
  const effEdge = effectiveEdge(settings);
  const edgeFrag = effEdge === 'off' ? '' : ':edge=' + effEdge;
  // The adaptive colour count only changes pixels for the adaptive palette.
  const colorFrag = isColorPalette(settings.palette) ? `:colors=${settings.colors}` : '';
  const customFrag = settings.palette === 'custom' ? `:custom=${settings.customHex}` : '';
  const conversionKey = useMemo(
    () =>
      image
        ? `${image.width}x${image.height}:${effectiveCols(settings)}:${settings.palette}${colorFrag}${customFrag}:${effectiveAlgorithm(settings)}:${modeOf(settings)}${editsKey(settings.edits)}${edgeFrag}`
        : null,
    [
      image,
      settings.cols,
      settings.asciiCols,
      settings.mode,
      settings.palette,
      settings.colors,
      settings.customHex,
      settings.algorithm,
      colorFrag,
      edgeFrag,
      settings.edits,
    ],
  );
  const conversionKeyRef = useRef(conversionKey);
  conversionKeyRef.current = conversionKey;
  const frameIsCurrent = Boolean(
    frame &&
    image &&
    frameSource &&
    frameSource.image === image &&
    frameSource.key === conversionKey,
  );

  useEffect(() => {
    if (!image || !conversionKey) {
      // No job to convert: drop any armed run so a stale tick cannot convert
      // over a cleared or not-yet-loaded preview.
      pendingRunRef.current = null;
      if (runTimerRef.current !== null) {
        clearTimeout(runTimerRef.current);
        runTimerRef.current = null;
      }
      setFrame(null);
      setFrameSource(null);
      setIsReconverting(false);
      setPendingTarget(null);
      setConvertPhase(null);
      setConvertProgress(null);
      return;
    }
    const client = clientRef.current;
    if (!client) return;
    const tNow = tRef.current;
    let cancelled = false;
    // Phase teardown for the superseded run, moved here from the effect
    // cleanup: that cleanup no longer owns the pending run (see the scheduler
    // note at the bottom of this effect), so this is the one place that still
    // runs on every tick. Without it, the previous run's 'prepare' phase would
    // survive the tick and the retranslate effect below would keep announcing
    // "Applying adjustments" instead of the new target. isReconverting and
    // pendingTarget are deliberately left alone: they are re-raised just below
    // for a reconversion, and staying set across ticks is what keeps the
    // pending pill from flickering.
    setConvertPhase(null);
    setConvertProgress(null);
    const isCurrentRequest = (): boolean =>
      !cancelled && imageRef.current === image && conversionKeyRef.current === conversionKey;
    // Target density for the pending signal (rows derive from cols +
    // edited size + aspect, so they are known before the worker answers).
    // Post-edit geometry is validated against the T7 cell budget here,
    // before any pixel-proxy canvas exists.
    const snapshotSettings = settingsRef.current;
    const targetCols = effectiveCols(snapshotSettings);
    const targetEdited = computeEditedSize(image.width, image.height, snapshotSettings.edits);
    const targetRows = effectiveRows(
      computeEditedRows(targetEdited.width, targetEdited.height, targetCols),
      snapshotSettings,
    );
    if (!isWithinOutputPixelBudget(targetCols, targetRows)) {
      raiseError({ messageKey: 'errors:outputLimit', statusKey: 'errors:outputLimit' });
      setStatus(tNow('errors:outputLimit'));
      setIsReconverting(false);
      setPendingTarget(null);
      setConvertPhase(null);
      setConvertProgress(null);
      return;
    }
    if (frameRef.current) {
      // Reconversion over an existing frame: keep the old canvas, raise
      // the pending status instead of replacing the displayed frame.
      setIsReconverting(true);
      setPendingTarget({ cols: targetCols, rows: targetRows });
    }
    setStatus(`${tNow('editor:status.converting')}: ${targetCols}×${targetRows}`);
    raiseError(null);

    // Early resample: read the output raster directly (one sample per output
    // pixel, high smoothing) instead of the full-res bitmap. The request
    // carries the explicit raster height, so the worker never re-derives it;
    // pixels.width/height shrink vs the source, so the worker sweep drops
    // 10-50x. Cache is keyed by bitmap+cols+rows+editKey so an edit change
    // re-reads at the new pixels.
    const readPixels = (cols: number, rows: number, edits: ImageEdits): ImageData => {
      const cached = pixelsCacheRef.current;
      const key = editsKey(edits);
      if (
        cached &&
        cached.source === image.bitmap &&
        cached.cols === cols &&
        cached.rows === rows &&
        cached.editKey === key &&
        !isPixelBufferDetached(cached.pixels)
      ) {
        return cached.pixels;
      }
      // Default edits take the legacy direct readback (zero overhead); any
      // real edit goes through the T8 pipeline (crop -> rotate/flip ->
      // aspect proxy -> tonal -> composite) on the small proxy, never
      // full-res. The bitmap is only read, never mutated.
      const fresh = isDefaultEdits(edits)
        ? bitmapToImageData(image.bitmap, { cols, rows })
        : editedBitmapToImageData(image.bitmap, cols, edits);
      pixelsCacheRef.current = { source: image.bitmap, cols, rows, editKey: key, pixels: fresh };
      return fresh;
    };

    const run = (): void => {
      if (!isCurrentRequest()) return;
      // Errors raised after this point belong to a newer action and must
      // survive this conversion's success (see applyFrame).
      const errorSeqAtStart = errorSeqRef.current;
      lastRunRef.current = Date.now();
      // Phase 1 (prepare): raise the pending state and yield one paint before
      // the synchronous readback, so the indicator is on screen before the
      // main thread blocks. The yield is a supersede window: settings/edits/
      // image may move during it, so the currency re-check after is mandatory
      // - a superseded run must not touch state nor dispatch a request.
      setConvertPhase('prepare');
      setConvertProgress(null);
      setStatus(tRef.current('editor:status.applying'));
      // Only the first conversion yields: with no canvas on screen yet, the
      // skeleton has to be composited before the synchronous readback blocks
      // the main thread. A reconversion keeps the old canvas visible (no
      // skeleton swap, only a pill repaint), so the double rAF there buys
      // nothing and costs one frame of latency per tick - which is exactly
      // what made live dragging expensive. The resolved-promise branch keeps
      // the body asynchronous either way.
      const painted = frameRef.current === null ? afterNextPaint() : Promise.resolve();
      void painted.then(() => {
        if (!isCurrentRequest()) return;
        const snapshot = settingsRef.current;
        const tt = tRef.current;
        const snapshotCols = effectiveCols(snapshot);
        const snapshotEdited = computeEditedSize(image.width, image.height, snapshot.edits);
        const snapshotRows = effectiveRows(
          computeEditedRows(snapshotEdited.width, snapshotEdited.height, snapshotCols),
          snapshot,
        );
        let pixels: ImageData;
        try {
          pixels = readPixels(snapshotCols, snapshotRows, snapshot.edits);
        } catch (err) {
          // Readback can fail (no 2d context, closed bitmap): announce instead
          // of leaving the preview pending forever on "Applying adjustments…".
          console.error('[convert] bitmapToImageData failed', err);
          setStatus(tt('errors:convertFail'));
          raiseError({ messageKey: 'errors:convertFail', statusKey: 'errors:convertFail' });
          setIsReconverting(false);
          setPendingTarget(null);
          setConvertPhase(null);
          setConvertProgress(null);
          return;
        }
        const colorMode = isColorPalette(snapshot.palette);
        // Custom hex: parse once per run; below the 2-ink floor the duo
        // fallback keeps a frame coming instead of an empty stage.
        const customParsed =
          snapshot.palette === 'custom' ? parseHexPalette(snapshot.customHex) : null;
        const customColors =
          customParsed !== null && customParsed.colors.length >= 2
            ? customParsed.colors
            : FALLBACK_CUSTOM;
        const base = {
          width: snapshotCols,
          height: snapshotRows,
          levels:
            snapshot.palette === 'custom'
              ? customColors.length
              : colorMode
                ? snapshot.colors
                : levelCountOf(snapshot.palette),
          algorithm: effectiveAlgorithm(snapshot),
          edge: effectiveEdge(snapshot),
          ...(colorMode && snapshot.palette !== 'custom' ? { colors: snapshot.colors } : {}),
          ...(snapshot.palette === 'custom' ? { paletteRgb: paletteBytes(customColors) } : {}),
        };
        const failConversion = (cause: unknown): void => {
          console.error('[convert] worker+sync failed', cause);
          if (isCurrentRequest()) {
            setStatus(tt('errors:convertFail'));
            raiseError({ messageKey: 'errors:convertFail', statusKey: 'errors:convertFail' });
            setIsReconverting(false);
            setPendingTarget(null);
            setConvertPhase(null);
            setConvertProgress(null);
          }
        };
        const applyFrame = (res: ConvertFrame): void => {
          if (!isCurrentRequest()) return;
          const colorMode = isColorPalette(snapshot.palette);
          const paletteBytes = res.palette;
          const levelsValid = colorMode
            ? paletteBytes !== undefined &&
              paletteBytes.length % 3 === 0 &&
              paletteBytes.length / 3 === res.levels &&
              res.levels >= 2 &&
              res.levels <= 256
            : res.levels === levelCountOf(snapshot.palette);
          if (
            res.width !== snapshotCols ||
            res.height !== snapshotRows ||
            !levelsValid ||
            res.indices.length !== res.width * res.height ||
            !isWithinOutputPixelBudget(res.width, res.height)
          ) {
            failConversion(
              new RangeError('Conversion response dimensions do not match the request'),
            );
            return;
          }
          setFrame({
            width: res.width,
            height: res.height,
            levels: res.levels,
            indices: res.indices,
            palette: colorMode ? paletteBytes : undefined,
          });
          setFrameSource({ image, key: conversionKey });
          // Only clear the error this run did not race: a newer rejection
          // (e.g. an unsupported file) must stay on screen.
          if (errorSeqRef.current === errorSeqAtStart) setAppError(null);
          setIsReconverting(false);
          setPendingTarget(null);
          setConvertPhase(null);
          setConvertProgress(null);
          setStatus(tt('editor:preview.updated', { cols: res.width, rows: res.height }));
        };
        // Phase 2 (convert): dispatch the sweep. The client already drops
        // stale progress ids; the run's currency check drops a superseded run
        // instance, and the sync backend simply never emits (indeterminate).
        setStatus(`${tt('editor:status.converting')}: ${targetCols}×${targetRows}`);
        setConvertPhase('convert');
        void client
          .request({ ...base, pixels }, (info) => {
            if (!isCurrentRequest()) return;
            setConvertProgress({ done: info.done, total: info.total });
          })
          .then((res) => {
            if (!isCurrentRequest()) return;
            if (!res) {
              // Superseded inside the client queue while this effect instance
              // still owns the phase state: clear it instead of leaving the
              // pending layer stuck.
              // An empty resolve means no newer run owns this one, so every
              // pending flag must be dropped even without a frame.
              setIsReconverting(false);
              setPendingTarget(null);
              setConvertPhase(null);
              setConvertProgress(null);
              return;
            }
            applyFrame(res);
          })
          .catch(() => {
            if (!isCurrentRequest()) return;
            // Worker backend failed: retry on the sync backend so the upload
            // still produces a frame. Reuse the small proxy buffer unless the
            // transfer attempt neutered it - a second small-proxy readback is
            // ~1ms and only paid when the buffer is actually detached.
            let retryPixels: ImageData = pixels;
            if (isPixelBufferDetached(pixels)) {
              try {
                retryPixels = readPixels(snapshotCols, snapshotRows, snapshot.edits);
              } catch (err) {
                console.error('[convert] bitmapToImageData failed', err);
                failConversion(err);
                return;
              }
            }
            try {
              const syncBackend = syncFallbackRef.current ?? createSyncBackend();
              syncFallbackRef.current = syncBackend;
              void syncBackend({ ...base, pixels: retryPixels, id: 0 })
                .then(applyFrame)
                .catch(failConversion);
            } catch (err) {
              failConversion(err);
            }
          });
      });
    };

    // Leading-edge cadence with a trailing settle, shared across settings
    // ticks. The armed run is NOT cancelled when a newer tick re-runs this
    // effect: the timer is armed once per window and the run body is swapped
    // for the newest one, so the run always executes with the settings and key
    // that are current when it fires. Cancelling it here instead (the previous
    // behavior) meant a drag's tick stream - which arrives faster than the
    // macrotask boundary the timer needs - cancelled every pending run before
    // it could execute, so the canvas only updated once the drag stopped.
    // The run body is fully ref-driven (settings/i18n all read at run
    // time), which is what makes swapping it safe.
    pendingRunRef.current = run;
    if (runTimerRef.current === null) {
      const wait = Math.max(0, CONVERSION_DEBOUNCE_MS - (Date.now() - lastRunRef.current));
      // Scheduled directly rather than through rAF so background/headless tabs
      // without a working rAF still convert; the in-run paint yield is bounded
      // by PAINT_YIELD_FALLBACK_MS for the same reason.
      runTimerRef.current = setTimeout(() => {
        runTimerRef.current = null;
        pendingRunRef.current?.();
      }, wait);
    }
    return () => {
      // Only this effect instance's run body is invalidated. Its closure holds
      // the image and key it was built for, and isCurrentRequest re-checks both
      // against the live refs, so a superseded body cannot touch state. The
      // timer survives on purpose - that is the whole point.
      cancelled = true;
    };
    // Intentionally [image, conversionKey]: settings/i18n flow through
    // refs so identical pixels never reconvert on locale or parent renders.
  }, [image, conversionKey]);

  // Retranslate status and error from semantic keys without reconverting.
  useEffect(() => {
    if (isLoadingImage) {
      setStatus(t('editor:status.loadingImage'));
    } else if (appError) {
      setStatus(t(appError.statusKey));
    } else if (frame && frameIsCurrent) {
      setStatus(t('editor:preview.updated', { cols: frame.width, rows: frame.height }));
    } else if (convertPhase === 'prepare') {
      // Phase-accurate retranslate: locale/settings churn during the prepare
      // window must not downgrade the status back to "Converting…".
      setStatus(t('editor:status.applying'));
    } else if (image) {
      const edited = computeEditedSize(image.width, image.height, settings.edits);
      const effCols = effectiveCols(settings);
      const rows = effectiveRows(computeEditedRows(edited.width, edited.height, effCols), settings);
      setStatus(`${t('editor:status.converting')}: ${effCols}×${rows}`);
    } else {
      setStatus(t('editor:status.noImage'));
    }
  }, [
    settings.locale,
    settings.cols,
    settings.asciiCols,
    settings.mode,
    settings.edits,
    image,
    frame,
    frameIsCurrent,
    appError,
    isLoadingImage,
    convertPhase,
    t,
  ]);

  const exportFrame =
    frameIsCurrent && !isLoadingImage && !isConverting && !isReconverting ? frame : null;

  // The edited source width, clamped into the control window: the "Source"
  // preset and the native default both come from here.
  const nativeCols = useMemo(
    () =>
      image
        ? clampCols(computeEditedSize(image.width, image.height, settings.edits).width).value
        : null,
    [image, settings.edits],
  );

  return (
    <div className="app">
      <header className="app-header">
        <h1 className="app-title">
          {t('common:appName')}{' '}
          <span className="app-title-sep" aria-hidden="true">
            ::
          </span>{' '}
          <span className="app-title-sub">{t('editor:title')}</span>
          <span className="app-cursor" aria-hidden="true" />
        </h1>
        <div className="app-header-actions">
          <LocaleSwitcher locale={settings.locale} onChange={handleLocale} />
          <button
            type="button"
            className="button button-secondary panel-toggle"
            aria-expanded={optionsOpen}
            aria-controls="options-sidebar"
            aria-label={t(optionsOpen ? 'editor:sidebar.hide' : 'editor:sidebar.show')}
            title={t(optionsOpen ? 'editor:sidebar.hide' : 'editor:sidebar.show')}
            onClick={() => setOptionsOpen((value) => !value)}
          >
            <PanelIcon />
          </button>
        </div>
      </header>

      <p role="status" aria-live="polite" data-testid="status" className="visually-hidden">
        {announcedStatus}
      </p>

      <div className="layout">
        <main className="viewport" ref={viewportRef}>
          <Preview
            frame={frame}
            cell={settings.cell}
            palette={settings.palette}
            algorithm={effectiveAlgorithm(settings)}
            mode={modeOf(settings)}
            asciiRamp={settings.asciiRamp}
            asciiColour={settings.asciiColour}
            asciiInvert={settings.asciiInvert}
            showOriginal={showOriginal && modeOf(settings) !== 'ascii'}
            originalData={originalPreview?.data ?? null}
            onToggleOriginal={() => setShowOriginal((v) => !v)}
            error={convertError}
            isConverting={isConverting}
            isReconverting={isReconverting}
            isLoadingImage={isLoadingImage}
            convertPhase={convertPhase}
            convertProgress={convertProgress}
            hasImage={image !== null}
            onFile={handleFileProp}
            onSample={handleSample}
            onClear={handleClear}
          />
          <Export
            frame={exportFrame}
            palette={settings.palette}
            mode={modeOf(settings)}
            asciiRamp={settings.asciiRamp}
            asciiColour={settings.asciiColour}
            asciiInvert={settings.asciiInvert}
            onStatus={handleStatus}
          />
        </main>

        <aside
          id="options-sidebar"
          className="sidebar"
          aria-label={t('editor:sidebar.options')}
          hidden={!optionsOpen}
        >
          <div className="sidebar-scroll">
            <Controls settings={settings} onChange={handleSettingsChange} nativeCols={nativeCols} />
          </div>
        </aside>
      </div>

      <footer className="statusbar">
        {/* Live region for the initial conversion only. Reconverts fire once
            per conversion window, so announcing the statusbar on each would be
            an SR storm; the pending state stays visible here and the settled
            result is announced through the debounced live region above. */}
        <span
          className="statusbar-status"
          role={isConverting ? 'status' : undefined}
          aria-live={isConverting ? 'polite' : undefined}
        >
          {isConverting && fileName
            ? `${t(convertPhase === 'prepare' ? 'editor:status.applying' : 'editor:status.converting')}: ${fileName}`
            : status}
        </span>
        {image && (
          <span className="statusbar-segment statusbar-nums">
            {image.width} × {image.height}
          </span>
        )}
        {isReconverting && pendingTarget ? (
          <span className="statusbar-segment statusbar-nums">
            {pendingTarget.cols}×{pendingTarget.rows}
          </span>
        ) : (
          frame && (
            <span className="statusbar-segment statusbar-nums">
              {frame.width}×{frame.height}
            </span>
          )
        )}
        {downscaled && (
          <span className="statusbar-segment">
            {t('errors:downscaled', { width: downscaled.width, height: downscaled.height })}
          </span>
        )}
        {animatedNotice && (
          <span className="statusbar-segment">{t('errors:animatedFirstFrame')}</span>
        )}
        {showClampedNote && (
          <span className="statusbar-segment">{t('errors:clamped', { max: MAX_COLS })}</span>
        )}
      </footer>
    </div>
  );
}
