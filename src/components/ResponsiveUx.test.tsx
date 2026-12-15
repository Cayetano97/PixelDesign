import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Controls from './Controls';
import { DEFAULT_EDITS } from '../lib/edits';
import type { Settings } from '../types';
import '../i18n';
import i18n from '../i18n';

// styles.css lives at the src root; vitest runs with cwd = project root.
const css = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8');
const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');

function blockAfter(marker: string): string {
  const at = cssNoComments.indexOf(marker);
  expect(at, marker).toBeGreaterThanOrEqual(0);
  const open = cssNoComments.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < cssNoComments.length; i += 1) {
    if (cssNoComments[i] === '{') depth += 1;
    if (cssNoComments[i] === '}') {
      depth -= 1;
      if (depth === 0) return cssNoComments.slice(at, i + 1);
    }
  }
  throw new Error(`unbalanced block for ${marker}`);
}

const baseSettings: Settings = {
  mode: 'dither',
  asciiCols: 160,
  asciiRamp: 'classic',
  asciiColour: 'cell',
  asciiInvert: false,
  customHex: '',
  cols: 100,
  cell: 8,
  palette: 'mono',
  colors: 32,
  algorithm: 'floyd',
  edge: 'off',
  locale: 'en',
  edits: { ...DEFAULT_EDITS },
};

describe('T12 sub-group headings', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('groups Controls under flat headings without cards or gradients', () => {
    render(<Controls settings={baseSettings} onChange={vi.fn()} />);
    expect(screen.getByRole('heading', { name: 'Size' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Dither' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Image edits' })).toBeInTheDocument();
    // Glow was a glyph paint effect; a pixel raster has no glyphs to glow.
    expect(screen.queryByRole('heading', { name: 'Glow' })).not.toBeInTheDocument();
  });

  it('keeps EN/ES parity for the group strings', async () => {
    for (const key of ['editor:controls.groupSize', 'editor:controls.groupDither'] as const) {
      expect(i18n.getFixedT('en')(key).length).toBeGreaterThan(0);
      expect(i18n.getFixedT('es')(key).length).toBeGreaterThan(0);
      expect(i18n.getFixedT('en')(key)).not.toBe(i18n.getFixedT('es')(key));
    }
    await i18n.changeLanguage('es');
    render(<Controls settings={baseSettings} onChange={vi.fn()} />);
    expect(screen.getByRole('heading', { name: 'Tamaño' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Tramado' })).toBeInTheDocument();
    await i18n.changeLanguage('en');
  });
});

describe('T12 motion contract in styles.css', () => {
  it('gates every :hover rule to fine pointers', () => {
    const gate = blockAfter('@media (hover: hover) and (pointer: fine)');
    for (const selector of [
      '.radio-pill:hover',
      '.button:hover',
      '.button-secondary:hover',
      '.dropzone:hover',
      '.preview-chooser:hover',
    ]) {
      expect(gate, selector).toContain(selector);
    }
    const withoutGate = cssNoComments.replace(gate, '');
    expect(withoutGate).not.toContain(':hover');
  });

  it('keeps microinteraction to token-only transform/opacity at or below 260ms', () => {
    // New T12 transitions name only opacity/border-color with the shared
    // ease token; each duration is 160-220ms, inside the 260ms ceiling.
    expect(cssNoComments).toContain('.preview-drop-overlay');
    expect(cssNoComments).toContain('opacity 160ms var(--ease-enter)');
    expect(cssNoComments).toContain('opacity 200ms var(--ease-enter)');
    expect(cssNoComments).toContain('border-color 200ms var(--ease-enter)');
    // Scope to the T12 rules (last .preview-drop-overlay occurrence, inside
    // the no-preference motion block): every duration there is within the
    // ceiling and no animation is introduced (transitions only, interruptible).
    const lastDrop = cssNoComments.lastIndexOf('.preview-drop-overlay');
    expect(lastDrop).toBeGreaterThanOrEqual(0);
    const t12Region = cssNoComments.slice(lastDrop, lastDrop + 1200);
    const durations = [...t12Region.matchAll(/(\d+)ms/g)].map((m) => Number(m[1]));
    expect(durations.length).toBeGreaterThan(0);
    for (const ms of durations) expect(ms).toBeLessThanOrEqual(260);
    expect(t12Region).not.toContain('animation');
  });

  it('keeps the reduced-motion kill and visible focus', () => {
    const kill = blockAfter('@media (prefers-reduced-motion: reduce)');
    expect(kill).toContain('animation: none');
    expect(kill).toContain('transition: none');
    expect(cssNoComments).toContain(':focus-visible');
  });

  it('drives the pending bar with transform-only motion inside the no-preference gate', () => {
    // T2 pending layer: the resting bar never animates and never grows via a
    // layout property; the determinate fill is a transform transition inside
    // the 200ms ceiling with the shared ease token.
    const base = blockAfter('.preview-progress {');
    expect(base).not.toContain('animation');
    expect(base).toContain('height: 2px');
    const gate = blockAfter('@media (prefers-reduced-motion: no-preference)');
    expect(gate).toContain('.preview-progress-fill');
    expect(gate).toContain('animation: preview-progress-slide');
    expect(gate).toContain('.preview-pending-dot');
    const transition = gate.match(
      /\.preview-progress-fill\s*\{[^}]*transition:\s*transform (\d+)ms var\(--ease-enter\)/,
    );
    expect(transition).not.toBeNull();
    expect(Number(transition?.[1])).toBeLessThanOrEqual(200);
  });

  it('renders the pending layer statically under reduced motion', () => {
    const kill = blockAfter('@media (prefers-reduced-motion: reduce)');
    // The indeterminate segment parks fully visible at low opacity instead of
    // freezing off-screen; nothing about the pending layer shifts layout.
    const selector = '.preview-progress.is-indeterminate .preview-progress-fill';
    expect(kill).toContain(selector);
    // The static fallback must be the reduce-block override itself, not the
    // base rule that exists outside the media query: pin its declarations so
    // deleting the override cannot pass on the base rule alone.
    const at = kill.indexOf(selector);
    expect(at).toBeGreaterThanOrEqual(0);
    const override = kill.slice(at, kill.indexOf('}', at) + 1);
    expect(override).toContain('width: 100%');
    expect(override).toContain('transform: none');
    expect(override).toContain('opacity: 0.5');
  });

  it('drives the export activity bar with transform-only motion and parks it statically', () => {
    // T3: the export strip's top-edge bar mirrors the preview pending bar -
    // absolutely positioned (no layout shift), transform-only sweep, and a
    // static full-width parking segment when motion is reduced.
    const base = blockAfter('.export-activity {');
    expect(base).not.toContain('animation');
    expect(base).toContain('position: absolute');
    expect(base).toContain('height: 2px');
    const gate = blockAfter('@media (prefers-reduced-motion: no-preference)');
    expect(gate).toContain('.export-activity.is-indeterminate .export-activity-fill');
    expect(gate).toContain('animation: preview-progress-slide');
    const kill = blockAfter('@media (prefers-reduced-motion: reduce)');
    const selector = '.export-activity.is-indeterminate .export-activity-fill';
    const at = kill.indexOf(selector);
    expect(at).toBeGreaterThanOrEqual(0);
    const override = kill.slice(at, kill.indexOf('}', at) + 1);
    expect(override).toContain('width: 100%');
    expect(override).toContain('transform: none');
    expect(override).toContain('opacity: 0.5');
  });

  it('renders the dither skeleton as a static checkerboard field under reduced motion', () => {
    // The loading placeholder is a 50% dither (repeating checkerboard) behind
    // one masked node; movement is opacity-only and gated.
    const base = blockAfter('.dither-skel-field {');
    expect(base).toContain('repeating-conic-gradient');
    expect(base).not.toContain('animation');
    const gate = blockAfter('@media (prefers-reduced-motion: no-preference)');
    expect(gate).toContain('.dither-skel .dither-skel-field');
    expect(gate).toContain('animation: dither-skel-breathe');
    const kill = blockAfter('@media (prefers-reduced-motion: reduce)');
    expect(kill).toContain('animation: none');
    expect(blockAfter('.dither-skel.is-static .dither-skel-field {')).toContain('animation: none');
  });

  it('keeps the 1-bit artifact crisp at any contain-fit scale', () => {
    // The preview canvas is nearest-neighbour: bilinear filtering would blend
    // the dither into grey and misrepresent the exported raster.
    expect(blockAfter('.preview-canvas {')).toContain('image-rendering: pixelated');
  });

  it('leaves the statusbar layout untouched (transition only, no layout change)', () => {
    // F1: the footer.statusbar keeps its flex layout; T12 only crossfades
    // the status text opacity - no rule touching .statusbar-status may
    // change display, position, flex, or overflow (layout-affecting).
    expect(cssNoComments).toContain('.statusbar');
    const rules: string[] = [];
    let from = 0;
    while (true) {
      const at = cssNoComments.indexOf('.statusbar-status', from);
      if (at < 0) break;
      const open = cssNoComments.indexOf('{', at);
      let depth = 0;
      let end = -1;
      for (let i = open; i < cssNoComments.length; i += 1) {
        if (cssNoComments[i] === '{') depth += 1;
        if (cssNoComments[i] === '}') {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      expect(end).toBeGreaterThan(open);
      rules.push(cssNoComments.slice(open + 1, end));
      from = end + 1;
    }
    expect(rules.length).toBeGreaterThan(0);
    for (const body of rules) {
      expect(body).not.toContain('display');
      expect(body).not.toContain('position');
    }
  });
});
