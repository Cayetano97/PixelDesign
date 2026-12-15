// Single source of truth for the live-tuning cadence.
//
// App debounces conversions into CONVERSION_DEBOUNCE_MS windows: slider drags
// coalesce into one conversion per window, always with the newest settings
// (latest-wins enforced by ConvertClient ids). Preview reuses the same window
// to budget canvas repaints, so it never paints faster than a new frame can
// arrive.
export const CONVERSION_DEBOUNCE_MS = 150;

// How long the accessible status must stay unchanged before it is announced.
// Every status change restarts this timer, so the guarantee is at most one
// announcement per window: a fast drag (which republishes the status once per
// tick, faster than the window) settles into a single announcement, but ticks
// spaced further apart than the window let the timer fire in between, so an
// intermediate "Converting… - NxM" can still be announced on a slow drag.
// Deriving it from the shared conversion window keeps the two cadences coupled
// instead of introducing a second, unrelated magic number.
export const ANNOUNCE_SETTLE_MS = CONVERSION_DEBOUNCE_MS * 2;

// Viewport-fit debounce: ResizeObserver bursts (window drag) coalesce into
// one cols refit + one reconversion after the stage settles.
export const FIT_DEBOUNCE_MS = 150;
