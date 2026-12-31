import { expect, test } from "@playwright/test";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  callResult,
  nextMatching,
  record,
  sendCall,
  stateHasSessionStatus,
  stateRevision,
  stop,
} from "../fixtures/runtime-worker-client";
import { createWorkerProfile } from "../fixtures/runtime-worker-profile";

const providerSource = `import { existsSync, watch } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
const provider = fauxProvider();
provider.setResponses([fauxAssistantMessage([fauxText("UNSTOPPED_REPLY")])]);
const root = join(import.meta.dirname, "..");
export default function heldStartup(pi) {
  pi.registerProvider(provider.provider);
  pi.on("before_agent_start", async () => {
    const release = join(root, "release");
    await new Promise((resolve) => {
      const watcher = watch(root, () => done());
      const done = () => {
        if (!existsSync(release)) return;
        watcher.close();
        resolve(undefined);
      };
      done();
    });
  });
}
`;

test("a stop during startup is reported as pending and the run is aborted when it starts", async () => {
  const profile = await createWorkerProfile({ providerSource });
  try {
    const worker = await profile.start();
    const created = await callResult(worker, 1, "createSession", {
      workspaceId: profile.workspacePath,
    });
    const sessionRef = created.result as { workspaceId: string; sessionId: string };
    await callResult(worker, 2, "subscribeState", {});
    await callResult(worker, 3, "subscribeSelectedTranscript", {});
    const baseline = await callResult(worker, 4, "getState", {});

    sendCall(worker, 5, "send", { sessionRef, text: "Start and stop" });
    sendCall(worker, 6, "stop", { sessionRef });
    expect(
      await nextMatching(worker, (message) => message.type === "result" && message.id === 6),
    ).toMatchObject({ ok: true, result: { stopped: false, pending: true } });
    expect(existsSync(join(profile.agentDir, "release"))).toBe(false);
    const beforeRelease = await callResult(worker, 7, "getState", {});

    await writeFile(join(profile.agentDir, "release"), "");
    const running = await nextMatching(worker, (message) =>
      stateHasSessionStatus(message, sessionRef, "running", stateRevision(beforeRelease.result)),
    );
    await nextMatching(worker, (message) =>
      stateHasSessionStatus(message, sessionRef, "idle", stateRevision(running.data)),
    );
    expect(stateRevision(running.data)).toBeGreaterThan(stateRevision(baseline.result));
    const settled = await callResult(worker, 8, "stop", { sessionRef });
    expect(settled).toMatchObject({ ok: true, result: { stopped: true } });
    expect(
      JSON.stringify(worker.messages.filter((message) => record(message)?.type === "event")),
    ).not.toContain("UNSTOPPED_REPLY");
    await stop(worker);
  } finally {
    await profile.dispose();
  }
});
