/* Motion (JS) mirrors of the CSS motion tokens in styles.css (the @theme
 * eases and the :root --duration-* properties). Use these in `transition`
 * props instead of inlining cubic-bezier arrays, so a curve is tuned in one
 * place. Durations are in seconds, Motion's unit. */

/** Enter, hover and exit. CSS: --ease-out / ease-out. */
export const EASE_OUT = [0.16, 1, 0.3, 1] as const;
/** Sheets, thumbs, indicators, switches. CSS: --ease-settle / ease-settle. */
export const EASE_SETTLE = [0.32, 0.72, 0, 1] as const;
/** On-screen move with no enter (ticker). CSS: --ease-in-out / ease-in-out. */
export const EASE_IN_OUT = [0.65, 0, 0.35, 1] as const;

/** Colour hover, tooltip in, every popup exit, icon swap. CSS: --duration-fast. */
export const DURATION_FAST = 0.15;
/** Popover/dialog enter, thumb slide, switch, collapsible. CSS: --duration-base. */
export const DURATION_BASE = 0.2;
