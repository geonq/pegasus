import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACCESSIBILITY_FONT_SCALE,
  isAccessibilityFontScale,
  scaledLineHeight,
} from "./accessibility-layout.ts";

test("accessibility layout switches at the large-text threshold", () => {
  assert.equal(isAccessibilityFontScale(1), false);
  assert.equal(isAccessibilityFontScale(ACCESSIBILITY_FONT_SCALE - 0.01), false);
  assert.equal(isAccessibilityFontScale(ACCESSIBILITY_FONT_SCALE), true);
  assert.equal(isAccessibilityFontScale(2.5), true);
});

test("invalid font scales keep the compact layout", () => {
  assert.equal(isAccessibilityFontScale(Number.NaN), false);
  assert.equal(isAccessibilityFontScale(Number.POSITIVE_INFINITY), false);
  assert.equal(isAccessibilityFontScale(-1), false);
});

// iOS scales lineHeight natively with the font; scaling it in JS as well doubled the factor.
test("line height is left for the native text layout to scale", () => {
  assert.equal(scaledLineHeight(18, 1), 18);
  assert.equal(scaledLineHeight(18, 1.5), 18);
  assert.equal(scaledLineHeight(18, 2.5), 18);
  assert.equal(scaledLineHeight(18, 0.8), 18);
  assert.equal(scaledLineHeight(18, Number.NaN), 18);
});
