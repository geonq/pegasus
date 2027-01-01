import { expect, test } from "@playwright/test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { callResult, sessionConfigInState, stop } from "../fixtures/runtime-worker-client";
import { createWorkerProfile } from "../fixtures/runtime-worker-profile";

const providerSource = `import { fauxProvider } from "@earendil-works/pi-ai";
const provider = fauxProvider({
  models: [{ id: "faux-1", reasoning: true }],
});
for (const model of provider.provider.getModels()) {
  model.thinkingLevelMap = { xhigh: "xhigh", max: "max" };
}
export default function fakeWorkerProvider(pi) {
  pi.registerProvider(provider.provider);
}
`;

const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

test("every thinking level the model supports is saved and still reported after a restart", async () => {
  const profile = await createWorkerProfile({ providerSource });
  try {
    const worker = await profile.start();
    let id = 0;
    const chats: { level: string; ref: { workspaceId: string; sessionId: string } }[] = [];
    for (const level of levels) {
      const created = await callResult(worker, ++id, "createSession", {
        workspaceId: profile.workspacePath,
      });
      expect(created).toMatchObject({ ok: true });
      const ref = created.result as { workspaceId: string; sessionId: string };
      const set = await callResult(worker, ++id, "setSessionThinkingLevel", {
        sessionRef: ref,
        thinkingLevel: level,
      });
      expect(set).toMatchObject({ ok: true });
      expect
        .soft(sessionConfigInState(set.result, ref)?.thinkingLevel, `reported ${level}`)
        .toBe(level);
      chats.push({ level, ref });
    }
    await stop(worker);

    const restarted = await profile.start();
    for (const { level, ref } of chats) {
      const selected = await callResult(restarted, ++id, "selectSession", { sessionRef: ref });
      expect(selected).toMatchObject({ ok: true });
      expect
        .soft(
          sessionConfigInState(selected.result, ref)?.thinkingLevel,
          `reported ${level} after restart`,
        )
        .toBe(level);
      expect
        .soft(await savedThinkingLevel(profile.agentDir, ref.sessionId), `saved ${level}`)
        .toBe(level);
    }
    await stop(restarted);
  } finally {
    await profile.dispose();
  }
});

async function savedThinkingLevel(agentDir: string, sessionId: string): Promise<unknown> {
  const sessionsDir = join(agentDir, "sessions");
  const files = await readdir(sessionsDir, { recursive: true });
  const file = files.find((name) => name.endsWith(".jsonl") && name.includes(sessionId));
  if (!file) throw new Error(`no session file for ${sessionId}`);
  const entries = (await readFile(join(sessionsDir, file), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string; thinkingLevel?: unknown });
  return entries.filter((entry) => entry.type === "thinking_level_change").at(-1)?.thinkingLevel;
}
