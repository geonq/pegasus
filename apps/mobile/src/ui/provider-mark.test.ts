import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { providerMark } from "./provider-mark.ts";

test("provider ids map to the desktop's brand marks", () => {
  assert.equal(providerMark("anthropic"), "claude");
  assert.equal(providerMark("claude-code"), "claude");
  assert.equal(providerMark("openai-codex"), "openai");
  assert.equal(providerMark("github-gpt"), "openai");
  assert.equal(providerMark("google-antigravity"), "gemini");
  assert.equal(providerMark("openscale"), "openscale");
  assert.equal(providerMark("openscale2"), "openscale");
  assert.equal(providerMark("ollama"), null);
});

test("the model id decides first for DeepSeek and Z.ai, whichever provider routes them", () => {
  assert.equal(providerMark("openscale", "deepseek/deepseek-v4"), "deepseek");
  assert.equal(providerMark("openscale2", "deepseek/deepseek-v4"), "deepseek");
  assert.equal(providerMark("openrouter", "z-ai/glm-5"), "zai");
  assert.equal(providerMark("zhipu", "GLM-4.6"), "zai");
  assert.equal(providerMark("deepseek/deepseek-r2"), "deepseek");
  // Only a leading id matches, as on the desktop.
  assert.equal(providerMark("anthropic", "claude-deepseek/x"), "claude");
  assert.equal(providerMark("openscale", "kimi-k3"), "openscale");
  assert.equal(providerMark("openscale2", "kimi-k3"), "openscale");
});

test("every mark has its 1x, 2x and 3x PNG", () => {
  const assets = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "assets", "providers");
  for (const mark of ["claude", "openai", "gemini", "deepseek", "zai", "openscale"]) {
    for (const suffix of ["", "@2x", "@3x"]) {
      assert.ok(existsSync(join(assets, `${mark}${suffix}.png`)), `${mark}${suffix}.png`);
    }
  }
});
