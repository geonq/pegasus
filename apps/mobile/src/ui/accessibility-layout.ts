export const ACCESSIBILITY_FONT_SCALE = 1.5;

/** Reflow controls before large Dynamic Type makes their labels compete for a horizontal row. */
export function isAccessibilityFontScale(fontScale: number): boolean {
  return Number.isFinite(fontScale) && fontScale >= ACCESSIBILITY_FONT_SCALE;
}

export function scaledLineHeight(lineHeight: number, fontScale: number): number {
  const scale = Number.isFinite(fontScale) ? Math.max(1, fontScale) : 1;
  return Math.ceil(lineHeight * scale);
}
