/**
 * The line height to pass in a style. React Native's iOS text layout already multiplies `lineHeight`
 * by the same Dynamic Type factor as the font (capped by maxFontSizeMultiplier), so scaling it here
 * too squared the factor and left screen-tall gaps between lines at the largest sizes.
 * shortcut: identity kept so call sites stay untouched; inline the base line heights when next edited.
 */
export function scaledLineHeight(lineHeight: number, _fontScale: number): number {
  return lineHeight;
}
