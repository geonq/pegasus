export const ACCESSIBILITY_FONT_SCALE = 1.5;

/** Reflow controls before large Dynamic Type makes their labels compete for a horizontal row. */
export function isAccessibilityFontScale(fontScale: number): boolean {
  return Number.isFinite(fontScale) && fontScale >= ACCESSIBILITY_FONT_SCALE;
}

/**
 * The line height to pass in a style. React Native's iOS text layout already multiplies `lineHeight`
 * by the same Dynamic Type factor as the font (capped by maxFontSizeMultiplier), so scaling it here
 * too squared the factor and left screen-tall gaps between lines at the largest sizes.
 * shortcut: identity kept so call sites stay untouched; inline the base line heights when next edited.
 */
export function scaledLineHeight(lineHeight: number, _fontScale: number): number {
  return lineHeight;
}
