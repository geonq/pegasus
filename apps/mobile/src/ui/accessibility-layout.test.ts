import assert from "node:assert/strict";
import { test } from "node:test";
import { scaledLineHeight } from "./accessibility-layout.ts";

// iOS scales lineHeight natively with the font; scaling it in JS as well doubled the factor.
test("line height is left for the native text layout to scale", () => {
  assert.equal(scaledLineHeight(18, 1), 18);
  assert.equal(scaledLineHeight(18, 1.5), 18);
  assert.equal(scaledLineHeight(18, 2.5), 18);
  assert.equal(scaledLineHeight(18, 0.8), 18);
  assert.equal(scaledLineHeight(18, Number.NaN), 18);
});
