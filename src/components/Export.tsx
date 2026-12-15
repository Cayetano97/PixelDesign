import { memo, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ConvertFrame } from '../lib/dither';
import type { PaletteId } from '../types';
import { asciiText, type RenderMode } from '../lib/modes';
import { downloadBlob } from '../lib/download';

interface ExportProps {
  frame: ConvertFrame | null;
  palette: PaletteId;
  onStatus: (message: string) => void;
  // Render mode + ASCII display choices (optional: default dither).
  mode?: RenderMode;
  asciiRamp?: SettingsAsciiRamp;
  asciiColour?: 'cell' | 'mono';
  asciiInvert?: boolean;
}

type SettingsAsciiRamp = 'classic' | 'blocks' | 'dots' | 'binary';

function ImageFileIcon() {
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
      <circle cx="5.75" cy="6.25" r="1" />
      <path d="M2.5 10.5 6 7.5l2.5 2 2.5-2.5 2.5 3" />
    </svg>
  );
}

// Phases this component can honestly observe in the PNG chain: loading the
// code-split renderer chunk, then the single downloadDitherPng run. Index
// upscale, compressor-chunk load, encode, and download all happen inside that
// one awaited call (lib/pngExport.ts) with nothing reported back, so finer
// phases would be guesses, not boundaries.
type ExportPhase = 'load' | 'render';

const EXPORT_FILENAME = 'dither.png';
const PIXEL_FILENAME = 'pixel-art.png';
const ASCII_PNG_FILENAME = 'ascii.png';
const ASCII_TXT_FILENAME = 'ascii.txt';

function Export({
  frame,
  palette,
  onStatus,
  mode = 'dither',
  asciiRamp,
  asciiColour = 'cell',
  asciiInvert = false,
}: ExportProps) {
  const { t } = useTranslation();
  const frameRef = useRef(frame);
  const mountedRef = useRef(true);
  frameRef.current = frame;
  // PNG is the only async target: while busy the action disables so a second
  // export cannot start over stale state and the button never double-fires.
  const [busy, setBusy] = useState(false);
  // Current PNG phase: drives the phase-accurate status text and the activity
  // bar's accessible name. Null whenever no export is running.
  const [phase, setPhase] = useState<ExportPhase | null>(null);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const disabled = !frame || busy;

  const phaseLabel = (next: ExportPhase): string =>
    next === 'load'
      ? t('editor:export.busy', { format: t('editor:export.shortPng') })
      : t('editor:export.rendering', { format: t('editor:export.shortPng') });

  useEffect(() => {
    mountedRef.current = true;
    frameRef.current = frame;
    return () => {
      mountedRef.current = false;
      frameRef.current = null;
    };
  }, [frame]);

  const handleAsciiPng = (): void => {
    if (!frame || busyRef.current) return;
    const requestedFrame = frame;
    const isCurrent = (): boolean => mountedRef.current && frameRef.current === requestedFrame;
    setBusy(true);
    setPhase('load');
    onStatus(phaseLabel('load'));
    void import('../lib/asciiExport')
      .then(({ downloadAsciiPng }) => {
        if (!isCurrent()) return false;
        setPhase('render');
        onStatus(phaseLabel('render'));
        return downloadAsciiPng(ASCII_PNG_FILENAME, requestedFrame, palette, {
          ramp: asciiRamp ?? 'classic',
          colour: asciiColour,
          invert: asciiInvert,
          isCurrent,
        }).then(() => true);
      })
      .then((exported) => {
        if (exported && isCurrent()) {
          onStatus(t('editor:export.done', { format: t('editor:export.shortPng') }));
        }
      })
      .catch(() => {
        if (isCurrent()) onStatus(t('errors:pngFail'));
      })
      .finally(() => {
        if (mountedRef.current) {
          setBusy(false);
          setPhase(null);
        }
      });
  };

  // TXT export: the glyph string itself. Synchronous and tiny (<=320x160
  // cells), so no chunk, no busy phase - just build, blob, download.
  const handleTxt = (): void => {
    if (!frame) return;
    const text = asciiText(frame, asciiRamp ?? 'classic', asciiInvert);
    downloadBlob(new Blob([text], { type: 'text/plain;charset=utf-8' }), ASCII_TXT_FILENAME);
    onStatus(t('editor:export.done', { format: t('editor:export.shortTxt') }));
  };

  const handlePng = (): void => {
    if (!frame || busyRef.current) return;
    const requestedFrame = frame;
    const isCurrent = (): boolean => mountedRef.current && frameRef.current === requestedFrame;
    setBusy(true);
    setPhase('load');
    onStatus(phaseLabel('load'));
    // PNG renderer is code-split: Preview first paint never downloads it.
    void import('../lib/pngExport')
      .then(({ downloadDitherPng }) => {
        if (!isCurrent()) return false;
        // The chunk resolved and the renderer call is about to start: only
        // now is the render phase (upscale + encode + download) honest.
        setPhase('render');
        onStatus(phaseLabel('render'));
        return downloadDitherPng(
          mode === 'pixel' ? PIXEL_FILENAME : EXPORT_FILENAME,
          requestedFrame,
          palette,
          isCurrent,
        ).then(() => true);
      })
      .then((exported) => {
        if (exported && isCurrent()) {
          onStatus(t('editor:export.done', { format: t('editor:export.shortPng') }));
        }
      })
      .catch(() => {
        if (isCurrent()) onStatus(t('errors:pngFail'));
      })
      .finally(() => {
        if (mountedRef.current) {
          setBusy(false);
          setPhase(null);
        }
      });
  };

  // Export bar: a fixed strip under the preview instead of header clutter.
  // Visible label stays short (PNG) while the accessible name keeps the full
  // action; on narrow viewports the label drops and the button goes icon-only.
  // While the PNG runs, aria-busy on the group marks the busy state and the
  // activity bar at the strip's top edge mirrors the preview pending bar; it
  // stays indeterminate because the PNG chain reports no measure back.
  return (
    <div className="export-bar" aria-labelledby="export-heading">
      {busy && phase ? (
        <div
          className="export-activity is-indeterminate"
          role="progressbar"
          aria-label={phaseLabel(phase)}
          data-testid="export-progress"
        >
          <span className="export-activity-fill" />
        </div>
      ) : null}
      <h2 id="export-heading" className="eyebrow export-bar-title">
        {t('editor:export.heading')}
      </h2>
      <div
        className="export-group"
        role="group"
        aria-label={t('editor:export.heading')}
        aria-busy={busy ? true : undefined}
      >
        <div className="export-actions">
          {mode === 'ascii' ? (
            <button
              type="button"
              className="button button-secondary"
              disabled={disabled}
              aria-label={t('editor:export.txt')}
              title={t('editor:export.txt')}
              onClick={handleTxt}
            >
              <span className="button-label">{t('editor:export.shortTxt')}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="button"
            disabled={disabled}
            aria-label={t('editor:export.png')}
            title={t('editor:export.png')}
            onClick={mode === 'ascii' ? handleAsciiPng : handlePng}
          >
            <ImageFileIcon />
            <span className="button-label">{t('editor:export.shortPng')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export default memo(Export);
