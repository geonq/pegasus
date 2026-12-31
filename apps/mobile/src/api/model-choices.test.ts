import assert from "node:assert/strict";
import { test } from "node:test";
import { modelLabel, modelMenu, providerTitle, runtimeModels } from "./model-choices.ts";

const claude = "claude-code-account-1";
const model = (providerId: string, providerName: string, modelId: string, label: string) => ({
  providerId,
  providerName,
  modelId,
  label,
  available: true,
  thinkingLevels: ["low", "high"],
  supportsImages: true,
});
const runtime = (models: readonly object[], enabledModelPatterns: readonly string[] = []) => ({
  models,
  providers: [
    { id: "openai", hasAuth: false },
    { id: claude, hasAuth: true },
    { id: "claude-code-account-2", hasAuth: true },
  ],
  settings: { enabledModelPatterns },
});
const listed = (value: unknown) =>
  runtimeModels(value)
    .filter((entry) => entry.listed)
    .map((entry) => `${entry.providerId}/${entry.modelId}`);

test("labels show the discovered version, not the CLI's bare or branded name", () => {
  assert.equal(modelLabel("claude-fable-5-2", "Fable (Claude Code)"), "Fable 5.2");
  assert.equal(modelLabel("claude-haiku-4-5-20251001", "Haiku"), "Haiku 4.5");
  assert.equal(modelLabel("claude-opus-5-5[1m]", "Opus"), "Opus 5.5 (1M context)");
  assert.equal(modelLabel("gpt-6.1-sol", "GPT-6.1 Sol"), "6.1 Sol");
  assert.equal(modelLabel("codex", "Codex"), "Codex");
  assert.equal(
    modelLabel("deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash"),
    "DeepSeek V4.1 Flash",
  );
  assert.equal(
    modelLabel("deepseek/deepseek-v4.1-flash-1017", "deepseek/deepseek-v4.1-flash-1017"),
    "DeepSeek V4.1 Flash 1017",
  );
  assert.equal(modelLabel("z-ai/glm-5.3-flash", "z-ai/glm-5.3-flash"), "GLM 5.3 Flash");
  assert.equal(modelLabel("deepseek/deepseek-v4.1-flash-1017"), "DeepSeek V4.1 Flash 1017");
  assert.equal(modelLabel("z-ai/glm-5.3-flash"), "GLM 5.3 Flash");
  assert.equal(modelLabel("claude-opus-5-5"), "Opus 5.5");
});

test("section titles drop the brand like the desktop picker", () => {
  assert.equal(providerTitle(claude, "Claude · hera"), "Hera");
  assert.equal(providerTitle("claude-code-account-2", "Claude account 2"), "Account 2");
  assert.equal(
    providerTitle("openai-account-1", "OpenAI ChatGPT subscription account 1"),
    "ChatGPT subscription account 1",
  );
  assert.equal(providerTitle("openai-codex", "OpenAI Codex"), "OpenAI Codex");
  assert.equal(providerTitle("antigravity", "Gemini"), "Antigravity");
  assert.equal(providerTitle("openscale", "openscale"), "OpenScale");
  assert.equal(providerTitle("openscale2", "openscale2"), "OpenScale 2");
});

test("only the newest enabled model of a family is listed; older ones keep their label", () => {
  const value = runtime(
    ["gpt-6-sol", "gpt-6.1-sol", "gpt-6-luna"].map((id) => model("openai", "OpenAI", id, id)),
    ["openai/gpt-6-sol"],
  );
  assert.deepEqual(listed(value), ["openai/gpt-6.1-sol"]);
  assert.equal(runtimeModels(value).length, 3);
});

test("an enabled Claude family survives version pruning, per account", () => {
  const value = runtime(
    [
      model(claude, "Claude · hera", "claude-sonnet-5", "Sonnet"),
      model(claude, "Claude · hera", "claude-haiku-4-5-20251001", "Haiku"),
      model("claude-code-account-2", "Claude · homer", "claude-sonnet-5", "Sonnet"),
    ],
    [`${claude}/claude-sonnet-4-5`],
  );
  assert.deepEqual(listed(value), [`${claude}/claude-sonnet-5`]);
});

test("models sort by their full names, not the shortened ones", () => {
  const value = runtime([
    model("openrouter", "OpenRouter", "openai/gpt-6.1", "OpenAI: GPT-6.1"),
    model("openrouter", "OpenRouter", "anthropic/claude-opus-5.5", "Anthropic: Claude Opus 5.5"),
  ]);
  assert.deepEqual(listed(value), [
    "openrouter/anthropic/claude-opus-5.5",
    "openrouter/openai/gpt-6.1",
  ]);
});

test("the menu puts signed-in accounts first and picks only a different model", () => {
  const models = runtimeModels(
    runtime([
      model("openai", "OpenAI", "gpt-6.1-sol", "GPT-6.1 Sol"),
      model("claude-code-account-2", "Claude", "claude-opus-5-5", "Opus"),
      model(claude, "Claude", "claude-opus-5-5", "Opus"),
    ]),
  );
  const picked: string[] = [];
  const sections = modelMenu(models, { providerId: claude, modelId: "claude-opus-5-5" }, (entry) =>
    picked.push(entry.providerId),
  );
  assert.equal(sections.length, 3);
  assert.equal(sections.at(-1)?.title, "OpenAI");
  const items = sections.flatMap((section) => section.items);
  assert.equal(items.filter((item) => item.selected).length, 1);
  for (const item of items) item.onPress();
  assert.deepEqual(picked.sort(), ["claude-code-account-2", "openai"]);
});
