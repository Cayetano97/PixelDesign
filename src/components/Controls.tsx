import { memo, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Settings } from '../types';
import Collapsible from './Collapsible';
import type { ImageEdits } from '../lib/edits';
import {
  BRIGHTNESS_MAX,
  BRIGHTNESS_MIN,
  CONTRAST_MAX,
  CONTRAST_MIN,
  DEFAULT_EDITS,
  GAMMA_MAX,
  GAMMA_MIN,
  SATURATION_MAX,
  SATURATION_MIN,
} from '../lib/edits';
import { COLS_PRESETS, MAX_CELL, MAX_COLS, MIN_CELL, MIN_COLS, clampCols } from '../lib/limits';
import { COLOR_PRESETS, PALETTE_IDS, isColorPalette, paletteCss, paletteOf } from '../lib/palette';
import { DITHER_ALGORITHMS } from '../lib/dither';
import { LOOKS, lookFor } from '../lib/looks';
import {
  ASCII_PRESETS,
  ASCII_RAMPS,
  ASCII_RAMP_IDS,
  MAX_ASCII_COLS,
  MIN_ASCII_COLS,
  PIXEL_PRESETS,
  asciiColourOf,
  modeOf,
  rampOf,
  type RenderMode,
} from '../lib/modes';
import { parseHexPalette } from '../lib/customPalette';

interface ControlsProps {
  settings: Settings;
  onChange: (patch: Partial<Settings>) => void;
  // Edited source width: seeds the "Source" preset so native resolution is one
  // click away (and shows what the default raster is).
  nativeCols?: number | null;
}

// Palette swatch: the ink/paper colours the artifact actually uses, dark to
// light. Decorative only - the radio input carries the accessible name.
function PaletteSwatch({ id, customHex = '' }: { id: Settings['palette']; customHex?: string }) {
  const parsed = id === 'custom' ? parseHexPalette(customHex).colors : null;
  const colors = parsed !== null && parsed.length >= 2 ? parsed : paletteOf(id).colors;
  return (
    <span className="palette-swatch" aria-hidden="true">
      {colors.map((color, index) => (
        <span
          key={index}
          className="palette-swatch-chip"
          style={{ background: paletteCss(color) }}
        />
      ))}
    </span>
  );
}

function Controls({ settings, onChange, nativeCols = null }: ControlsProps) {
  const { t } = useTranslation();
  // Keep a persisted non-preset count selectable instead of showing an empty
  // control after a migration or a hand-edited value.
  const mode = modeOf(settings);
  const isAscii = mode === 'ascii';
  const isPixel = mode === 'pixel';
  const widthValue = isAscii ? settings.asciiCols : settings.cols;
  const widthMin = isAscii ? MIN_ASCII_COLS : MIN_COLS;
  const widthMax = isAscii ? MAX_ASCII_COLS : MAX_COLS;
  const colorOptions = COLOR_PRESETS.includes(settings.colors)
    ? COLOR_PRESETS
    : [...COLOR_PRESETS, settings.colors].sort((a, b) => a - b);

  // Precise width: the slider stays live (one commit per tick, coalesced by
  // the shared conversion window), while the numeric input stages a text draft
  // that commits once on Enter/blur - typing "120" never converts at "1".
  const [colsDraft, setColsDraft] = useState<string | null>(null);
  // Custom palette text stages locally and commits on blur (like the exact
  // width draft): typing a hex list must not reconvert per keystroke.
  const [hexDraft, setHexDraft] = useState<string | null>(null);
  useEffect(() => {
    setHexDraft(null);
  }, [settings.customHex]);
  const [colsInvalid, setColsInvalid] = useState(false);
  useEffect(() => {
    setColsDraft(null);
    setColsInvalid(false);
  }, [settings.cols]);

  const commitColsDraft = (raw: string | null): void => {
    if (raw === null) return;
    const parsed = Number(raw.trim());
    if (raw.trim() === '' || !Number.isFinite(parsed)) {
      setColsInvalid(true);
      return;
    }
    // Bounded: clamp to the documented window (App clamps again; the clamp note
    // still fires there for out-of-range commits).
    onChange({ cols: clampCols(parsed).value });
  };

  // Image edits: every control commits through onChange (coalesced by the
  // shared conversion window, like the width slider). Reset restores
  // DEFAULT_EDITS while keeping the decoded bitmap - distinct from Remove
  // image in Preview, which discards the bitmap itself. Crop inputs are
  // percentages of the source (normalized 0..1 upstream); untouched they read
  // as the full frame and keep the conversion key stable.
  const patchEdits = (patch: Partial<ImageEdits>): void =>
    onChange({ edits: { ...settings.edits, ...patch } });
  const cropPct = settings.edits.crop ?? { x: 0, y: 0, w: 1, h: 1 };
  const setCropPct = (field: 'x' | 'y' | 'w' | 'h', percent: number): void => {
    patchEdits({ crop: { ...cropPct, [field]: percent / 100 } });
  };

  return (
    <section className="panel controls" aria-labelledby="controls-heading">
      <h2 id="controls-heading">{t('editor:controls.heading')}</h2>

      {/* Mode switch: one raster, three artifacts. Buttons (aria-pressed)
          like the look presets below; selecting Pixel also parks the grid
          at a chunky 128 so the conversion reads as pixel art immediately. */}
      <div className="field mode-field">
        <span className="field-label" id="mode-label">
          {t('editor:modes.label')}
        </span>
        <div className="mode-switch" role="group" aria-labelledby="mode-label">
          {(
            [
              ['pixel', '▦'],
              ['dither', '░▒▓'],
              ['ascii', ':/@'],
            ] as const
          ).map(([id, glyph]) => (
            <button
              key={id}
              type="button"
              className="button button-secondary mode-button"
              aria-pressed={mode === id}
              onClick={() =>
                onChange(
                  id === 'pixel'
                    ? { mode: id as RenderMode, cols: 128, cell: 4 }
                    : { mode: id as RenderMode },
                )
              }
            >
              <span className="mode-glyph" aria-hidden="true">
                {glyph}
              </span>
              {t(`editor:modes.${id}`)}
            </button>
          ))}
        </div>
      </div>

      {/* Progressive disclosure: the primary groups start open; image edits
          start collapsed so the options column fits on one screen. Every group
          stays expandable - nothing is hidden permanently. */}
      <Collapsible title={t('editor:controls.groupSize')} headingId="group-size">
        <div className="field-row">
          <div className="field">
            <label className="field-label" htmlFor="cols-range">
              {isAscii ? t('editor:controls.characters') : t('editor:controls.width')}: {widthValue}
              {isAscii ? '' : ' px'}
            </label>
            <input
              id="cols-range"
              type="range"
              min={widthMin}
              max={widthMax}
              step={1}
              value={widthValue}
              aria-valuetext={
                isAscii
                  ? t('editor:controls.charactersValue', { value: widthValue })
                  : t('editor:controls.widthValue', { value: widthValue })
              }
              onChange={(event) =>
                onChange(
                  isAscii
                    ? { asciiCols: Number(event.target.value) }
                    : { cols: Number(event.target.value) },
                )
              }
            />
          </div>

          {isAscii ? null : (
            <div className="field">
              <label className="field-label" htmlFor="cell-range">
                {t('editor:controls.pixelSize')}: {settings.cell}px
              </label>
              <input
                id="cell-range"
                type="range"
                min={MIN_CELL}
                max={MAX_CELL}
                step={1}
                value={settings.cell}
                aria-valuetext={t('editor:controls.pixelSizeValue', { value: settings.cell })}
                aria-describedby="cell-zoom-hint"
                onChange={(event) => onChange({ cell: Number(event.target.value) })}
              />
              <p className="field-hint" id="cell-zoom-hint">
                {t('editor:controls.pixelSizeHint')}
              </p>
            </div>
          )}
        </div>

        {isAscii ? null : (
          <div className="field">
            <label className="field-label" htmlFor="cols-number">
              {t('editor:controls.widthNumber')}
            </label>
            <input
              id="cols-number"
              className="cols-number"
              type="number"
              min={MIN_COLS}
              max={MAX_COLS}
              step={1}
              value={colsDraft ?? String(settings.cols)}
              aria-invalid={colsInvalid}
              aria-describedby={colsInvalid ? 'cols-number-error' : 'cols-resolution-hint'}
              onChange={(event) => {
                setColsDraft(event.target.value);
                if (
                  event.target.value.trim() !== '' &&
                  Number.isFinite(Number(event.target.value))
                ) {
                  setColsInvalid(false);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitColsDraft(colsDraft);
                if (event.key === 'Escape') {
                  setColsDraft(null);
                  setColsInvalid(false);
                }
              }}
              onBlur={() => {
                if (colsDraft === null) return;
                if (colsDraft.trim() === '' || !Number.isFinite(Number(colsDraft))) {
                  setColsDraft(null);
                  setColsInvalid(true);
                  return;
                }
                commitColsDraft(colsDraft);
              }}
            />
            {colsInvalid ? (
              <p className="field-error" id="cols-number-error">
                {t('editor:controls.widthInvalid', { min: MIN_COLS, max: MAX_COLS })}
              </p>
            ) : (
              <p className="field-hint" id="cols-resolution-hint">
                {t('editor:controls.widthHint')}
              </p>
            )}
          </div>
        )}
        <div className="field">
          <span className="field-label" id="cols-presets-label">
            {t('editor:controls.widthPresets')}
          </span>
          <div className="preset-row" role="group" aria-labelledby="cols-presets-label">
            {isAscii
              ? ASCII_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className="button button-secondary preset-button"
                    aria-pressed={settings.asciiCols === preset}
                    onClick={() => onChange({ asciiCols: preset })}
                  >
                    {preset}
                  </button>
                ))
              : isPixel
                ? PIXEL_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className="button button-secondary preset-button"
                      aria-pressed={settings.cols === preset}
                      onClick={() => onChange({ cols: preset })}
                    >
                      {preset}
                    </button>
                  ))
                : null}
            {!isAscii && !isPixel && nativeCols !== null ? (
              <button
                type="button"
                className="button button-secondary preset-button"
                aria-pressed={settings.cols === nativeCols}
                title={t('editor:controls.widthSourceHint', { value: nativeCols })}
                onClick={() => onChange({ cols: nativeCols })}
              >
                {t('editor:controls.widthSource')} {nativeCols}
              </button>
            ) : null}
            {!isAscii && !isPixel
              ? COLS_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className="button button-secondary preset-button"
                    aria-pressed={settings.cols === preset}
                    onClick={() => onChange({ cols: preset })}
                  >
                    {preset}
                  </button>
                ))
              : null}
          </div>
        </div>
      </Collapsible>

      <Collapsible
        title={t(
          mode === 'pixel'
            ? 'editor:controls.groupPixel'
            : mode === 'ascii'
              ? 'editor:controls.groupAscii'
              : 'editor:controls.groupDither',
        )}
        headingId="group-dither"
      >
        {mode === 'dither' ? (
          <>
            <div className="field">
              <span className="field-label" id="look-label">
                {t('editor:controls.look')}
              </span>
              <div className="preset-row" role="group" aria-labelledby="look-label">
                {LOOKS.map((look) => (
                  <button
                    key={look.id}
                    type="button"
                    className="button button-secondary preset-button"
                    aria-pressed={
                      isColorPalette(settings.palette) &&
                      lookFor(settings.colors, settings.algorithm) === look.id
                    }
                    onClick={() =>
                      onChange({
                        palette: 'original',
                        colors: look.colors,
                        algorithm: look.algorithm,
                      })
                    }
                  >
                    {t(`editor:looks.${look.id}`)}
                  </button>
                ))}
              </div>
              <p className="field-hint">{t('editor:controls.lookHint')}</p>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="algorithm-select">
                {t('editor:controls.algorithm')}
              </label>
              <select
                id="algorithm-select"
                className="select"
                value={settings.algorithm}
                onChange={(event) =>
                  onChange({ algorithm: event.target.value as Settings['algorithm'] })
                }
              >
                {DITHER_ALGORITHMS.map((algorithm) => (
                  <option key={algorithm} value={algorithm}>
                    {t(`editor:algorithms.${algorithm}`)}
                  </option>
                ))}
              </select>
              <p className="field-hint">{t(`editor:algorithmHints.${settings.algorithm}`)}</p>
            </div>
          </>
        ) : mode === 'pixel' ? (
          <p className="field-hint">{t('editor:controls.pixelHint')}</p>
        ) : (
          <>
            <div className="field">
              <label className="field-label" htmlFor="ascii-ramp-select">
                {t('editor:controls.ramp')}
              </label>
              <select
                id="ascii-ramp-select"
                className="select"
                value={rampOf(settings)}
                onChange={(event) =>
                  onChange({ asciiRamp: event.target.value as Settings['asciiRamp'] })
                }
              >
                {ASCII_RAMP_IDS.map((id) => (
                  <option key={id} value={id}>
                    {t(`editor:ramps.${id}`)} {ASCII_RAMPS[id]}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="ascii-colour-select">
                {t('editor:controls.asciiColour')}
              </label>
              <select
                id="ascii-colour-select"
                className="select"
                value={asciiColourOf(settings)}
                onChange={(event) =>
                  onChange({ asciiColour: event.target.value as Settings['asciiColour'] })
                }
              >
                <option value="cell">{t('editor:controls.asciiColourCell')}</option>
                <option value="mono">{t('editor:controls.asciiColourMono')}</option>
              </select>
            </div>
            <div className="field">
              <div className="radio-group">
                <label className="radio-pill">
                  <input
                    type="checkbox"
                    checked={settings.asciiInvert === true}
                    onChange={(event) => onChange({ asciiInvert: event.target.checked })}
                  />
                  {t('editor:controls.asciiInvert')}
                </label>
              </div>
            </div>
            <p className="field-hint">{t('editor:controls.asciiHint')}</p>
          </>
        )}

        <div className="field">
          <span className="field-label" id="palette-label">
            {t('editor:controls.palette')}
          </span>
          <div
            className="radio-group palette-group"
            role="radiogroup"
            aria-labelledby="palette-label"
          >
            {PALETTE_IDS.map((id) => (
              <label className="radio-pill" key={id}>
                <input
                  type="radio"
                  name="palette"
                  value={id}
                  checked={settings.palette === id}
                  onChange={() => onChange({ palette: id })}
                />
                <PaletteSwatch id={id} customHex={settings.customHex} />
                {t(`editor:palettes.${id}`)}
              </label>
            ))}
          </div>
          <p className="field-hint">{t('editor:controls.paletteHint')}</p>
        </div>

        {isColorPalette(settings.palette) && settings.palette !== 'custom' ? (
          <div className="field">
            <label className="field-label" htmlFor="colors-select">
              {t('editor:controls.colors')}: {settings.colors}
            </label>
            <select
              id="colors-select"
              className="select"
              value={settings.colors}
              onChange={(event) => onChange({ colors: Number(event.target.value) })}
            >
              {colorOptions.map((count) => (
                <option key={count} value={count}>
                  {count}
                </option>
              ))}
            </select>
            <p className="field-hint">{t('editor:controls.colorsHint')}</p>
          </div>
        ) : null}

        {settings.palette === 'custom' ? (
          <div className="field">
            <label className="field-label" htmlFor="custom-hex">
              {t('editor:controls.customHex')}
            </label>
            <textarea
              id="custom-hex"
              className="select custom-hex-input"
              rows={4}
              spellCheck={false}
              value={hexDraft ?? settings.customHex}
              aria-describedby="custom-hex-hint"
              onChange={(event) => setHexDraft(event.target.value)}
              onBlur={() => {
                if (hexDraft !== null && hexDraft !== settings.customHex) {
                  onChange({ customHex: hexDraft });
                }
              }}
            />
            {(() => {
              const parsed = parseHexPalette(hexDraft ?? settings.customHex);
              if (
                (hexDraft ?? settings.customHex).trim() !== '' &&
                (parsed.colors.length < 2 || parsed.invalid > 0)
              ) {
                return (
                  <p className="field-error" id="custom-hex-error">
                    {t('editor:controls.customHexInvalid', {
                      count: parsed.colors.length,
                      invalid: parsed.invalid,
                    })}
                  </p>
                );
              }
              return (
                <p className="field-hint" id="custom-hex-hint">
                  {t('editor:controls.customHexHint')}
                </p>
              );
            })()}
          </div>
        ) : null}

        {isAscii ? null : (
          <div className="field">
            <label className="field-label" htmlFor="edge-select">
              {t('editor:controls.edge')}
            </label>
            <select
              id="edge-select"
              className="select"
              value={settings.edge}
              onChange={(event) => onChange({ edge: event.target.value as Settings['edge'] })}
            >
              <option value="off">{t('editor:controls.edgeOff')}</option>
              <option value="sobel">{t('editor:controls.edgeSobel')}</option>
            </select>
          </div>
        )}
      </Collapsible>

      <Collapsible title={t('editor:edits.heading')} headingId="edits-heading" defaultOpen={false}>
        <div className="field">
          <div className="radio-group" role="radiogroup" aria-labelledby="edits-heading">
            {([0, 90, 180, 270] as const).map((deg) => (
              <label className="radio-pill" key={deg}>
                <input
                  type="radio"
                  name="rotate"
                  value={deg}
                  checked={settings.edits.rotate === deg}
                  onChange={() => patchEdits({ rotate: deg })}
                />
                {t('editor:edits.rotate')} {deg}°
              </label>
            ))}
          </div>
        </div>

        <div className="field">
          <div className="radio-group">
            <label className="radio-pill">
              <input
                type="checkbox"
                checked={settings.edits.flipH}
                onChange={(event) => patchEdits({ flipH: event.target.checked })}
              />
              {t('editor:edits.flipH')}
            </label>
            <label className="radio-pill">
              <input
                type="checkbox"
                checked={settings.edits.flipV}
                onChange={(event) => patchEdits({ flipV: event.target.checked })}
              />
              {t('editor:edits.flipV')}
            </label>
            <label className="radio-pill">
              <input
                type="checkbox"
                checked={settings.edits.invert}
                onChange={(event) => patchEdits({ invert: event.target.checked })}
              />
              {t('editor:edits.invert')}
            </label>
          </div>
        </div>

        <div className="field-row">
          <div className="field">
            <label className="field-label" htmlFor="gamma-range">
              {t('editor:edits.gamma')}: {settings.edits.gamma}
            </label>
            <input
              id="gamma-range"
              type="range"
              min={GAMMA_MIN}
              max={GAMMA_MAX}
              step={0.1}
              value={settings.edits.gamma}
              aria-valuetext={t('editor:edits.gammaValue', { value: settings.edits.gamma })}
              onChange={(event) => patchEdits({ gamma: Number(event.target.value) })}
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="saturation-range">
              {t('editor:edits.saturation')}: {settings.edits.saturation}%
            </label>
            <input
              id="saturation-range"
              type="range"
              min={SATURATION_MIN}
              max={SATURATION_MAX}
              step={1}
              value={settings.edits.saturation}
              aria-valuetext={t('editor:edits.saturationValue', {
                value: settings.edits.saturation,
              })}
              onChange={(event) => patchEdits({ saturation: Number(event.target.value) })}
            />
          </div>
        </div>

        <div className="field-row">
          <div className="field">
            <label className="field-label" htmlFor="brightness-range">
              {t('editor:edits.brightness')}: {settings.edits.brightness}%
            </label>
            <input
              id="brightness-range"
              type="range"
              min={BRIGHTNESS_MIN}
              max={BRIGHTNESS_MAX}
              step={1}
              value={settings.edits.brightness}
              aria-valuetext={t('editor:edits.brightnessValue', {
                value: settings.edits.brightness,
              })}
              onChange={(event) => patchEdits({ brightness: Number(event.target.value) })}
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="contrast-range">
              {t('editor:edits.contrast')}: {settings.edits.contrast}%
            </label>
            <input
              id="contrast-range"
              type="range"
              min={CONTRAST_MIN}
              max={CONTRAST_MAX}
              step={1}
              value={settings.edits.contrast}
              aria-valuetext={t('editor:edits.contrastValue', { value: settings.edits.contrast })}
              onChange={(event) => patchEdits({ contrast: Number(event.target.value) })}
            />
          </div>
        </div>

        <div className="field">
          <span className="field-label" id="edits-bg-label">
            {t('editor:edits.background')}
          </span>
          <div className="radio-group" role="radiogroup" aria-labelledby="edits-bg-label">
            <label className="radio-pill">
              <input
                type="radio"
                name="editBackground"
                value="black"
                checked={settings.edits.background === 'black'}
                onChange={() => patchEdits({ background: 'black' })}
              />
              {t('editor:edits.bgBlack')}
            </label>
            <label className="radio-pill">
              <input
                type="radio"
                name="editBackground"
                value="white"
                checked={settings.edits.background === 'white'}
                onChange={() => patchEdits({ background: 'white' })}
              />
              {t('editor:edits.bgWhite')}
            </label>
          </div>
        </div>

        <div className="field">
          <span className="field-label" id="edits-crop-label">
            {t('editor:edits.crop')}
          </span>
          <div className="crop-grid" role="group" aria-labelledby="edits-crop-label">
            {(
              [
                ['x', 'cropX'],
                ['y', 'cropY'],
                ['w', 'cropW'],
                ['h', 'cropH'],
              ] as const
            ).map(([field, labelKey]) => (
              <label className="crop-cell" key={field}>
                <span className="crop-name">{t(`editor:edits.${labelKey}`)}</span>
                <input
                  type="number"
                  className="crop-input"
                  min={0}
                  max={100}
                  step={1}
                  value={Math.round(cropPct[field] * 100)}
                  aria-label={t(`editor:edits.${labelKey}`)}
                  onChange={(event) => setCropPct(field, Number(event.target.value))}
                />
              </label>
            ))}
          </div>
        </div>

        <div className="field">
          <button
            type="button"
            className="button button-secondary preset-button"
            onClick={() => onChange({ edits: { ...DEFAULT_EDITS } })}
          >
            {t('editor:edits.reset')}
          </button>
        </div>
      </Collapsible>
    </section>
  );
}

export default memo(Controls);
