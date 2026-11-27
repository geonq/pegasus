import type { OrbFrame } from "thinking-orbs/engine";

/** One dot or line of a thinking orb as plain absolutely positioned View styles. */
export interface OrbDotStyle {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly borderRadius: number;
  readonly backgroundColor: string;
  readonly opacity: number;
}
export interface OrbLineStyle {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly backgroundColor: string;
  readonly opacity: number;
  readonly transform: readonly [{ readonly rotate: string }];
}

/** The engine tunes frames for 20, 32 and 64 only; smaller orbs draw the 20 frame scaled down. */
export const ORB_PRESET_SIZE = 20;
/** Views per orb stay cheap: ribbon (composing) yields ~208 dots at 20 px, ring ~120. */
export const ORB_MAX_DOTS = 60;

/**
 * The engine's untinted inkColor (thinking-orbs core: g = round((dark ? 1 - w : w) * 255), alpha
 * a ?? 1). Alpha goes to `opacity`, which equals an rgba fill on a leaf View; canvas clamps rgba
 * alpha to 0..1 and braid emits ~1.01, so clamp it the same way.
 */
function alpha(a: number | undefined): number {
  return Math.min(1, Math.max(0, a ?? 1));
}

function ink(white: number, dark: boolean): string {
  const w = Math.min(1, Math.max(0, white));
  const hex = Math.round((dark ? 1 - w : w) * 255)
    .toString(16)
    .padStart(2, "0");
  return `#${hex}${hex}${hex}`;
}

/**
 * Even stride over the z-sorted dots, so a thinned orb keeps its whole shape and back-to-front
 * order instead of losing its far side.
 */
function thin<T>(items: readonly T[], max: number): readonly T[] {
  if (items.length <= max) return items;
  return Array.from({ length: max }, (_, i) => items[Math.floor((i * items.length) / max)]!);
}

/** Lines first, then dots, like the engine's paintFrame; `scale` maps preset px to drawn pt. */
export function orbStyles(
  frame: OrbFrame,
  dark: boolean,
  scale = 1,
  maxDots = ORB_MAX_DOTS,
): { readonly dots: readonly OrbDotStyle[]; readonly lines: readonly OrbLineStyle[] } {
  const lines = frame.lines.map((line): OrbLineStyle => {
    const dx = (line.x2 - line.x1) * scale;
    const dy = (line.y2 - line.y1) * scale;
    const length = Math.hypot(dx, dy);
    const width = line.w * scale;
    const cx = ((line.x1 + line.x2) / 2) * scale;
    const cy = ((line.y1 + line.y2) / 2) * scale;
    return {
      left: cx - length / 2,
      top: cy - width / 2,
      width: length,
      height: width,
      backgroundColor: ink(line.white, dark),
      opacity: alpha(line.a),
      transform: [{ rotate: `${Math.atan2(dy, dx)}rad` }],
    };
  });
  const dots = thin(frame.dots, maxDots).map((dot): OrbDotStyle => {
    const r = dot.r * scale;
    return {
      left: dot.x * scale - r,
      top: dot.y * scale - r,
      width: r * 2,
      height: r * 2,
      borderRadius: r,
      backgroundColor: ink(dot.white, dark),
      opacity: alpha(dot.a),
    };
  });
  return { dots, lines };
}
