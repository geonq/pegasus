import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";

test("Stop reports a failed abort and still clears the running state", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-stop-outcome-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "workspace");
  await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
  let runtime!: AgentSessionRuntime;
  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(root, "catalogs.json"),
    createAgentSessionRuntimeImpl: async (options) => {
      runtime = await createAgentSessionRuntimeWithNpmFallback({
        ...options!,
        agentDir,
        resolveInitialModel: (modelRuntime) => {
          modelRuntime.registerProvider("stop-outcome", {
            baseUrl: "https://stop-outcome.invalid/v1",
            apiKey: "stop-outcome-key",
            api: "openai-completions",
            streamSimple: () => createAssistantMessageEventStream(),
            models: [
              {
                id: "silent",
                name: "Silent",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128_000,
                maxTokens: 4_096,
              },
            ],
          });
          return modelRuntime.getModel("stop-outcome", "silent");
        },
      });
      return runtime;
    },
  });
  const { ref } = await driver.createSession({ workspaceId: "stop-outcome", path: cwd });
  t.after(() => driver.closeSession(ref));

  assert.deepEqual(await driver.cancelCurrentRun(ref), { stopped: true });

  const abort = runtime.session.abort.bind(runtime.session);
  runtime.session.abort = async () => {
    throw new Error("abort broke");
  };
  assert.deepEqual(await driver.cancelCurrentRun(ref), { stopped: false, error: "abort broke" });
  runtime.session.abort = abort;
});
