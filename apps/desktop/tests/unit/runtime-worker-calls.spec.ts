import { expect, test } from "@playwright/test";
import { callResult, record, stop } from "../fixtures/runtime-worker-client";
import { createWorkerProfile, DEFAULT_PROVIDER_SOURCE } from "../fixtures/runtime-worker-profile";

test("text printed by extensions and startup tracing stays out of the protocol stream", async () => {
  const previousTrace = process.env.PI_APP_STARTUP_TRACE;
  process.env.PI_APP_STARTUP_TRACE = "1";
  const profile = await createWorkerProfile({
    providerSource: `${DEFAULT_PROVIDER_SOURCE}
console.log("extension console text");
process.stdout.write("extension stdout text\\n");
`,
  });
  try {
    const worker = await profile.start();
    const created = await callResult(worker, 1, "createSession", {
      workspaceId: profile.workspacePath,
    });
    expect(created).toMatchObject({ ok: true });
    await stop(worker);
    for (const text of ["[startup] ", "extension console text", "extension stdout text"]) {
      expect(worker.stderr()).toContain(text);
    }
  } finally {
    if (previousTrace === undefined) delete process.env.PI_APP_STARTUP_TRACE;
    else process.env.PI_APP_STARTUP_TRACE = previousTrace;
    await profile.dispose();
  }
});

test("two chats created at once each get their own reference", async () => {
  const profile = await createWorkerProfile();
  try {
    const worker = await profile.start();
    const workspaceId = profile.workspacePath;
    const [first, second] = await Promise.all([
      callResult(worker, 1, "createSession", { workspaceId, title: "First chat" }),
      callResult(worker, 2, "createSession", { workspaceId, title: "Second chat" }),
    ]);
    expect(first).toMatchObject({ ok: true });
    expect(second).toMatchObject({ ok: true });
    const state = await callResult(worker, 3, "getState", {});
    const workspaces = record(state.result)?.workspaces as {
      sessions: { id: string; title: string }[];
    }[];
    const titles = new Map(workspaces[0]!.sessions.map((entry) => [entry.id, entry.title]));
    expect(titles.get(record(first.result)?.sessionId as string)).toBe("First chat");
    expect(titles.get(record(second.result)?.sessionId as string)).toBe("Second chat");
    await stop(worker);
  } finally {
    await profile.dispose();
  }
});

test("an earlier call's error does not fail a later call", async () => {
  const profile = await createWorkerProfile();
  try {
    const worker = await profile.start();
    const workspaceId = profile.workspacePath;
    const [failed, created] = await Promise.all([
      callResult(worker, 1, "createSession", { workspaceId: "missing-workspace" }),
      callResult(worker, 2, "createSession", { workspaceId }),
    ]);
    expect(failed).toMatchObject({
      ok: false,
      error: { message: "Unknown workspace: missing-workspace" },
    });
    expect(created).toMatchObject({ ok: true, result: { workspaceId } });
    await callResult(worker, 3, "createSession", { workspaceId: "missing-workspace" });
    expect(await callResult(worker, 4, "stop", { sessionRef: created.result })).toMatchObject({
      ok: true,
      result: { stopped: true },
    });
    await stop(worker);
  } finally {
    await profile.dispose();
  }
});
