import { expect, test } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { callResult, sessionConfigInState, stop } from "../fixtures/runtime-worker-client";
import { createWorkerProfile, type WorkerProfileOptions } from "../fixtures/runtime-worker-profile";

const providerSource = `import { fauxProvider } from "@earendil-works/pi-ai";
const provider = fauxProvider({
  models: [{ id: "faux-1", reasoning: true }, { id: "faux-2", reasoning: true }],
});
export default function fakeWorkerProvider(pi) {
  pi.registerProvider(provider.provider);
}
`;

async function newChatConfig(
  settings: WorkerProfileOptions["settings"],
  projectSettings?: Record<string, unknown>,
) {
  const profile = await createWorkerProfile({ providerSource, settings });
  try {
    if (projectSettings) {
      await mkdir(join(profile.workspacePath, ".pi"), { recursive: true });
      await writeFile(
        join(profile.workspacePath, ".pi", "settings.json"),
        JSON.stringify(projectSettings),
      );
    }
    const worker = await profile.start();
    const created = await callResult(worker, 1, "createSession", {
      workspaceId: profile.workspacePath,
    });
    expect(created).toMatchObject({ ok: true });
    const state = await callResult(worker, 2, "getState", {});
    const sessionRef = created.result as { workspaceId: string; sessionId: string };
    const config = sessionConfigInState(state.result, sessionRef);
    await stop(worker);
    return config;
  } finally {
    await profile.dispose();
  }
}

test("a saved default model that no longer exists falls back to an available one", async () => {
  expect(await newChatConfig({ defaultModel: "removed-model" })).toMatchObject({
    provider: "faux",
    modelId: "faux-1",
  });
});

test("a saved default whose provider is signed out falls back to an available model", async () => {
  expect(
    await newChatConfig({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-5" }),
  ).toMatchObject({ provider: "faux", modelId: "faux-1" });
});

test("a per-model thinking level wins over the default thinking level", async () => {
  expect(
    await newChatConfig({
      defaultThinkingLevel: "low",
      modelThinkingLevels: { "faux/faux-1": "high" },
    }),
  ).toMatchObject({ modelId: "faux-1", thinkingLevel: "high" });
});

test("the project's own default model wins over the global one", async () => {
  expect(await newChatConfig({}, { defaultModel: "faux-2" })).toMatchObject({
    provider: "faux",
    modelId: "faux-2",
  });
});
