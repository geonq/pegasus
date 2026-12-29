// node --test --experimental-strip-types src/features/home/home-text.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cleanPreview,
  cleanTitle,
  clockTime,
  elapsed,
  homeSummary,
  modelName,
  shortAddress,
} from "./home-text.ts";

test("titles lose markdown and line breaks", () => {
  assert.equal(cleanTitle("## Fix `the` **build**\nplease"), "Fix the build please");
  assert.equal(cleanTitle("See [docs](http://x.y) now"), "See docs now");
  assert.equal(cleanTitle("  `` "), "Untitled chat");
});

test("an empty preview stays empty", () => {
  assert.equal(cleanPreview("  \n "), "");
  assert.equal(cleanPreview("Done.\n\nPushed `main`"), "Done. Pushed main");
});

test("the summary names only what is non-zero", () => {
  assert.equal(homeSummary(0, 0), null);
  assert.equal(homeSummary(1, 0), "1 needs you");
  assert.equal(homeSummary(2, 1), "2 need you · 1 working");
});

test("the address drops its scheme", () => {
  assert.equal(shortAddress("http://100.1.2.3:47219/"), "100.1.2.3:47219");
});

test("elapsed run time is short and never negative", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z");
  assert.equal(elapsed("2026-11-24T11:59:20.000Z", now), "40s");
  assert.equal(elapsed("2026-11-24T11:56:00.000Z", now), "4m");
  assert.equal(elapsed("2026-11-24T10:48:00.000Z", now), "1h 12m");
  assert.equal(elapsed("2026-11-24T10:00:00.000Z", now), "2h");
  assert.equal(elapsed("2026-11-24T12:01:00.000Z", now), "");
  assert.equal(elapsed(undefined, now), "");
});

test("model names are short: the PC's label without the family, else the id made readable", () => {
  assert.equal(
    modelName("claude-opus-5-5", new Map([["claude-opus-5-5", "Claude Opus 5.5"]])),
    "Opus 5.5",
  );
  assert.equal(modelName("claude-opus-5-5"), "Opus 5.5");
  assert.equal(modelName("claude-sonnet-5"), "Sonnet 5");
  assert.equal(modelName("gpt-6.1"), "GPT-6.1");
  assert.equal(modelName("deepseek-v4"), "DeepSeek V4");
  assert.equal(modelName("deepseek/deepseek-v4.1-flash-1017"), "DeepSeek V4.1 Flash 1017");
  assert.equal(modelName("z-ai/glm-5.3-flash"), "GLM 5.3 Flash");
  assert.equal(modelName(undefined), "");
});

test("clock time pads minutes", () => {
  assert.equal(clockTime(new Date(2026, 10, 24, 9, 5).getTime()), "9:05");
});
