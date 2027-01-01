import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager, type AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import { SessionSupervisor } from "../dist/session-supervisor.js";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";
import { forcePersistPiSession } from "../dist/compat/pi-session-persistence.js";

const providerSource = `import { fauxProvider } from "@earendil-works/pi-ai";
const provider = fauxProvider({ models: [{ id: "faux-1", reasoning: true }] });
export default (pi) => pi.registerProvider(provider.provider);
`;

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

for (const target of ["the same", "another"]) {
  await test(`a fork of a chat with no saved thinking level into ${target} workspace runs the default`, async (t) => {
    const chat = await createChat(t, target);
    await dropThinkingEntries(chat.sessionFile);
    await chat.supervisor.openSession(chat.ref);
    assert.deepEqual(await chat.forkThinkingLevels(), ["high", "high"]);
  });

  await test(`a fork of a chat saved as off into ${target} workspace stays off`, async (t) => {
    const chat = await createChat(t, target, "off");
    await chat.supervisor.openSession(chat.ref);
    assert.deepEqual(await chat.forkThinkingLevels(), ["off", "off"]);
  });
}

async function createChat(t: TestContext, target: string, thinkingLevel?: string) {
  const root = await mkdtemp(join(tmpdir(), "pi-fork-thinking-"));
  const agentDir = join(root, "agent");
  const sourcePath = join(root, "workspace");
  const otherPath = join(root, "other-workspace");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await mkdir(sourcePath);
  await mkdir(otherPath);
  await symlink(
    resolve(import.meta.dirname, "..", "..", "..", "node_modules"),
    join(agentDir, "node_modules"),
    "junction",
  );
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      packages: [],
      defaultProvider: "faux",
      defaultModel: "faux-1",
      defaultThinkingLevel: "high",
    }),
  );
  await writeFile(join(agentDir, "extensions", "faux-provider.ts"), providerSource);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const runtimes: AgentSessionRuntime[] = [];
  const supervisor = new SessionSupervisor({
    agentDir,
    catalogFilePath: join(root, "catalogs.json"),
    createAgentSessionRuntimeImpl: async (options) => {
      const runtime = await createAgentSessionRuntimeWithNpmFallback(options);
      runtimes.push(runtime);
      return runtime;
    },
  });
  t.after(async () => {
    for (const runtime of runtimes) await runtime.dispose();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });

  const workspace = await supervisor.registerWorkspace(sourcePath);
  const targetWorkspace =
    target === "another" ? await supervisor.registerWorkspace(otherPath) : workspace;
  const snapshot = await supervisor.createSession(workspace);
  if (thinkingLevel) await supervisor.setSessionThinkingLevel(snapshot.ref, thinkingLevel);
  const manager: SessionManager = runtimes[0]!.session.sessionManager;
  const questionId = manager.appendMessage({
    role: "user",
    content: "question",
    timestamp: Date.now(),
  });
  const answerId = manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "answer" }],
    api: "faux",
    provider: "faux",
    model: "faux-1",
    usage,
    stopReason: "stop",
    timestamp: Date.now(),
  });
  forcePersistPiSession(manager);
  const sessionFile = manager.getSessionFile()!;
  await supervisor.closeSession(snapshot.ref);

  return {
    supervisor,
    ref: snapshot.ref,
    sessionFile,
    async forkThinkingLevels() {
      const levels: string[] = [];
      for (const [sourceMessageId, position] of [
        [answerId, "at"],
        [questionId, "before"],
      ] as const) {
        await supervisor.forkSession(snapshot.ref, { targetWorkspace, sourceMessageId, position });
        levels.push(runtimes.at(-1)!.session.thinkingLevel);
      }
      return levels;
    },
  };
}

async function dropThinkingEntries(sessionFile: string): Promise<void> {
  const replaced = new Map<string, string | null>();
  const kept: string[] = [];
  for (const line of (await readFile(sessionFile, "utf8")).split("\n").filter(Boolean)) {
    const entry = JSON.parse(line) as { type: string; id: string; parentId?: string | null };
    if (entry.parentId && replaced.has(entry.parentId))
      entry.parentId = replaced.get(entry.parentId);
    if (entry.type === "thinking_level_change") replaced.set(entry.id, entry.parentId ?? null);
    else kept.push(JSON.stringify(entry));
  }
  await writeFile(sessionFile, `${kept.join("\n")}\n`);
}
