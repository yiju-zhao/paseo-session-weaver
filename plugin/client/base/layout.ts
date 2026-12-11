/**
 * The three layouts every base screen is drawn in. `desktop`: the full table. `panel`: one column in a pointer-driven
 * window (a sidebar panel, a narrowed desktop window, the space left beside Steward). `phone`: the same column where
 * there is no hover, so what hover reveals elsewhere sits behind a long press.
 */
export type Layout = 'desktop' | 'panel' | 'phone';

/** Below this the table's columns no longer fit their content. */
export const DESKTOP_MIN_WIDTH = 1000;

/** `width` is that of the screen's own root, not the window: a panel beside a conversation is narrow in a wide window. */
export function layoutFor(width: number, isCompactHost: boolean): Layout {
  if (isCompactHost) return 'phone';
  return width >= DESKTOP_MIN_WIDTH ? 'desktop' : 'panel';
}

/** How long ago `at` was, as short as a table cell needs it: `now`, `12m`, `5h`, `16d`. */
export function ago(at: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(at)) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return minutes + 'm';
  if (minutes < 24 * 60) return Math.floor(minutes / 60) + 'h';
  return Math.floor(minutes / (24 * 60)) + 'd';
}

export const FLOATING_SCROLL_INSET = 4;
export const FLOATING_SCROLL_MIN_THUMB = 28;
const FLOATING_SCROLL_OVERFLOW_EPSILON = 2;

export type FloatingThumbGeometry = {
  top: number;
  height: number;
  maxScroll: number;
  maxThumbTop: number;
};

/**
 * Computes the floating overlay scrollbar thumb geometry (`top` & `height` in px) for a scroll viewport.
 * Returns `null` when content fits within the viewport so no scrollbar thumb is rendered.
 */
export function computeFloatingThumb(
  viewportHeight: number,
  contentHeight: number,
  scrollTop: number,
  inset: number = FLOATING_SCROLL_INSET,
  minThumb: number = FLOATING_SCROLL_MIN_THUMB,
): FloatingThumbGeometry | null {
  const maxScroll = contentHeight - viewportHeight;
  if (viewportHeight <= 0 || maxScroll <= FLOATING_SCROLL_OVERFLOW_EPSILON) return null;
  const trackHeight = Math.max(0, viewportHeight - inset * 2);
  if (trackHeight <= 0) return null;
  const height = Math.min(trackHeight, Math.max(minThumb, Math.round((viewportHeight / contentHeight) * trackHeight)));
  const maxThumbTop = Math.max(0, trackHeight - height);
  const clampedScroll = Math.max(0, Math.min(maxScroll, scrollTop));
  const top = inset + (maxThumbTop > 0 ? (clampedScroll / maxScroll) * maxThumbTop : 0);
  return { top, height, maxScroll, maxThumbTop };
}

/** Computes the clamped `scrollTop` after dragging a floating scrollbar thumb vertically by `deltaY` pixels. */
export function scrollTopForThumbDelta(
  startScrollTop: number,
  deltaY: number,
  maxScroll: number,
  maxThumbTop: number,
): number {
  if (maxScroll <= 0 || maxThumbTop <= 0) return 0;
  return Math.max(0, Math.min(maxScroll, startScrollTop + (deltaY / maxThumbTop) * maxScroll));
}

/** Computes the target `scrollTop` when pressing at `trackY` (px from viewport top) along the overlay track. */
export function scrollTopForTrackPress(
  trackY: number,
  thumb: FloatingThumbGeometry,
  inset: number = FLOATING_SCROLL_INSET,
): number {
  if (thumb.maxScroll <= 0 || thumb.maxThumbTop <= 0) return 0;
  const desiredThumbOffset = Math.max(0, Math.min(thumb.maxThumbTop, trackY - inset - thumb.height / 2));
  return (desiredThumbOffset / thumb.maxThumbTop) * thumb.maxScroll;
}
