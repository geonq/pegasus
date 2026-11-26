import { expect, test } from "@playwright/test";
import type { SessionDriverEvent } from "@pi-gui/session-driver";
import { createEmptyDesktopAppState, type DesktopAppState } from "../../contracts/desktop-state";
import {
  chatLink,
  decidePhoneNotifications,
  plainLine,
} from "../../electron/remote/phone-notification-rules";
import { sendNtfy, normalizeNtfyServer } from "../../electron/remote/phone-notifier";

const ws = "D:\\Pi\\projects\\sprintline";

function state(): DesktopAppState {
  return {
    ...createEmptyDesktopAppState(),
    workspaces: [
      {
        id: ws,
        name: "sprintline",
        sessions: [
          { id: "main", title: "Fix **login**", preview: "Changed `auth.ts` in D:\\x\\y.ts ok" },
          { id: "kid", title: "Child", preview: "" },
        ],
      },
    ],
    orchestrationChildren: [
      {
        id: "c",
        parentWorkspaceId: ws,
        parentSessionId: "main",
        childWorkspaceId: ws,
        childSessionId: "kid",
      },
    ],
  } as unknown as DesktopAppState;
}

const ref = (sessionId: string) => ({ workspaceId: ws, sessionId });
const away = { isViewed: () => false };
const dialog = (sessionId: string, requestId = "q1"): SessionDriverEvent =>
  ({
    type: "hostUiRequest",
    sessionRef: ref(sessionId),
    timestamp: "t",
    request: { kind: "confirm", requestId, title: "Allow `git push`?", message: "m" },
  }) as SessionDriverEvent;
const completed = (sessionId: string, runId = "r1"): SessionDriverEvent =>
  ({
    type: "runCompleted",
    sessionRef: ref(sessionId),
    timestamp: "t",
    runId,
  }) as SessionDriverEvent;
const failed = (sessionId: string): SessionDriverEvent =>
  ({
    type: "runFailed",
    sessionRef: ref(sessionId),
    timestamp: "t",
    runId: "r2",
    error: { message: "Rate limit hit" },
  }) as SessionDriverEvent;

test("a child's own run never notifies", () => {
  expect(decidePhoneNotifications(completed("kid"), state(), away)).toEqual([]);
  expect(decidePhoneNotifications(failed("kid"), state(), away)).toEqual([]);
});

test("a dialog notifies once with high priority; a child's dialog surfaces on the main chat", () => {
  const [own] = decidePhoneNotifications(dialog("main"), state(), away);
  expect(own).toMatchObject({
    title: "Fix login",
    body: "Needs your decision: Allow git push?",
    priority: "high",
    click: `pegasus://chat?workspace=${encodeURIComponent(ws)}&session=main`,
  });
  const [fromChild] = decidePhoneNotifications(dialog("kid", "q9"), state(), away);
  expect(fromChild?.click).toBe(chatLink(ref("main")));
  expect(fromChild?.dedupeKey).not.toBe(own?.dedupeKey);
  // Same dialog twice yields the same key, which the notifier sends once.
  expect(decidePhoneNotifications(dialog("main"), state(), away)[0]?.dedupeKey).toBe(
    own?.dedupeKey,
  );
});

test("done is once per run and carries one stripped line without paths", () => {
  const [done] = decidePhoneNotifications(completed("main"), state(), away);
  expect(done?.body.startsWith("Done\n")).toBe(true);
  expect(done?.body).not.toMatch(/[\\`]/u);
  expect(done?.priority).toBe("default");
  expect(decidePhoneNotifications(completed("main", "r2"), state(), away)[0]?.dedupeKey).not.toBe(
    done?.dedupeKey,
  );
  expect(decidePhoneNotifications(completed("main"), state(), away)[0]?.dedupeKey).toBe(
    done?.dedupeKey,
  );
});

test("failed says Failed; stop and other events say nothing; a viewed chat is silent", () => {
  expect(decidePhoneNotifications(failed("main"), state(), away)[0]?.body).toBe(
    "Failed\nRate limit hit",
  );
  const stopped = {
    type: "sessionUpdated",
    sessionRef: ref("main"),
    timestamp: "t",
  } as unknown as SessionDriverEvent;
  expect(decidePhoneNotifications(stopped, state(), away)).toEqual([]);
  expect(decidePhoneNotifications(completed("main"), state(), { isViewed: () => true })).toEqual(
    [],
  );
  expect(decidePhoneNotifications(dialog("main"), state(), { isViewed: () => true })).toEqual([]);
});

test("plainLine strips markdown, paths and long tokens", () => {
  expect(plainLine("## **Hi** [x](http://a) C:\\a\\b sk-abcdefabcdefabcdefabcdefabcd")).toBe(
    "Hi x … …",
  );
});

test("sendNtfy posts headers and body to server/topic and fails on a non-2xx", async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  const ok = (async (url: string, init: RequestInit) => {
    seen = { url, init };
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const settings = { enabled: true, server: "https://ntfy.example", topic: "pegasus-abc12345" };
  await sendNtfy(
    settings,
    { title: "T", body: "Done", tags: ["bell"], priority: "high", click: "pegasus://chat?x=1" },
    ok,
  );
  expect(seen?.url).toBe("https://ntfy.example/pegasus-abc12345");
  expect(seen?.init.headers).toMatchObject({
    Title: "T",
    Priority: "high",
    Click: "pegasus://chat?x=1",
  });
  const bad = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
  await expect(
    sendNtfy(settings, { title: "T", body: "b", tags: [], priority: "default", click: "c" }, bad),
  ).rejects.toThrow(/HTTP 500/u);
  expect(normalizeNtfyServer("https://ntfy.sh/")).toBe("https://ntfy.sh");
  expect(() => normalizeNtfyServer("ftp://x")).toThrow();
});
