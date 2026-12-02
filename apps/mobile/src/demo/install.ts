import { Platform, Settings } from "react-native";
import type { SelectedTranscript, TranscriptItem, WorkspaceRecord } from "../api/types";
import {
  DEMO_URL,
  demoAccountLimits,
  demoGit,
  demoPatch,
  demoReview,
  demoRuntime,
  demoState,
  demoTranscript,
  demoTurns,
  demoUsageReport,
  demoWorkspaces,
} from "./demo-data";

/**
 * Dev-only demo mode, for screenshots on a simulator with no PC: a stand-in PC answers the app's
 * own calls at the network boundary (the WebSocket on /v1/ws), so
 * the real provider, client and screens run unchanged. It is compiled in only when the bundle is
 * built with EXPO_PUBLIC_PEGASUS_DEMO=1 (Expo inlines the variable); release builds and published
 * updates never set it, so there it is off. Pair with the launch argument
 * `-PegasusPairingLink <DEMO_PAIRING_LINK>`; `-PegasusDemoScreen Chat|Review|Settings|NewChat|Usage`
 * opens a screen and `-PegasusDemoOverlay menu|sheet|confirm` shows a floating layer on it.
 * `-PegasusDemoAgents 1` gives the main chat 16 subagents and an hour of history.
 * `-PegasusDemoOffline <from>,<to>` drops the stand-in PC between those seconds after launch (the
 * stream breaks and every call fails), so an end-to-end run sees offline and reconnecting.
 * `-PegasusDemoStream <s>` adds a line to the running chat every <s> seconds.
 * `-PegasusDemoAtlas <url>` answers POST /v1/phone/atlas with the page at <url>, a map the PC built
 * from a real project (`-PegasusDemoScreen Atlas` opens it).
 */
export const DEMO_ENABLED = process.env.EXPO_PUBLIC_PEGASUS_DEMO === "1";

/** What the launch arguments ask the demo to show, or null outside demo mode. */
export function demoLaunch(): { screen?: string; overlay?: string } | null {
  if (!DEMO_ENABLED || Platform.OS !== "ios") return null;
  const screen: unknown = Settings.get("PegasusDemoScreen");
  const overlay: unknown = Settings.get("PegasusDemoOverlay");
  return {
    ...(typeof screen === "string" ? { screen } : {}),
    ...(typeof overlay === "string" ? { overlay } : {}),
  };
}

type Listener = (frame: string) => void;

function installDemo() {
  const now = Date.now();
  const busy = Platform.OS === "ios" && String(Settings.get("PegasusDemoAgents")) === "1";
  let workspaces: WorkspaceRecord[] = demoWorkspaces(now, busy);
  let revision = 1;
  let selected = { workspaceId: "pegasus", sessionId: "phone-design" };
  let announced = false;
  let defaults = { provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "high" };
  const reviewed = new Set<string>(["f2"]);
  // Chats started from the phone, and every chat the phone has written to since launch.
  const newChats = new Map<string, SelectedTranscript>();
  const transcriptOf = (workspaceId: string, sessionId: string) =>
    newChats.get(sessionId) ?? demoTranscript(now, workspaceId, sessionId, busy);
  // What the PC holds for a running chat: queued messages, and dialogs answered from the phone.
  let queued: {
    id: string;
    mode: "followUp";
    text: string;
    attachments?: object[];
    createdAt: string;
  }[] = [];
  const answered = new Set<string>();
  let ids = 0;
  const streams = new Set<Listener>();
  const [offFrom, offTo] = String(Settings.get("PegasusDemoOffline") ?? "")
    .split(",")
    .map(Number);
  const offline = () => {
    if (!offFrom || !offTo) return false;
    const at = (Date.now() - now) / 1000;
    return at >= offFrom && at < offTo;
  };
  const runtime = () => ({
    ...demoRuntime(),
    settings: {
      defaultProvider: defaults.provider,
      defaultModelId: defaults.modelId,
      defaultThinkingLevel: defaults.thinkingLevel,
    },
  });
  const state = () => {
    const base = demoState(now, workspaces, revision, selected, busy);
    const runtimes = { pegasus: runtime(), seher: runtime(), uni: runtime() };
    const dialogs = Object.fromEntries(
      Object.entries(base.sessionExtensionUiBySession ?? {}).map(([key, ui]) => [
        key,
        { ...ui, pendingDialogs: ui.pendingDialogs.filter((d) => !answered.has(d.requestId)) },
      ]),
    );
    return {
      ...base,
      runtimeByWorkspace: runtimes,
      queuedComposerMessages: queued,
      sessionExtensionUiBySession: dialogs,
    } as typeof base;
  };
  const frame = (event: unknown) => JSON.stringify(event);
  const publish = () => {
    revision += 1;
    for (const send of streams) send(frame({ type: "stateChanged", state: state() }));
  };
  const editSession = (target: { workspaceId: string; sessionId: string }, edit: object) => {
    workspaces = workspaces.map((workspace) =>
      workspace.id !== target.workspaceId
        ? workspace
        : {
            ...workspace,
            sessions: workspace.sessions.map((session) =>
              session.id === target.sessionId ? { ...session, ...edit } : session,
            ),
          },
    );
    publish();
    return state();
  };

  const sessionOf = (target: { workspaceId: string; sessionId: string }) =>
    workspaces
      .find((workspace) => workspace.id === target.workspaceId)
      ?.sessions.find((session) => session.id === target.sessionId);
  const announce = (target: { workspaceId: string; sessionId: string }) => {
    if (target.sessionId !== selected.sessionId) return;
    for (const send of streams) {
      send(
        frame({
          type: "selectedTranscriptChanged",
          transcript: transcriptOf(target.workspaceId, target.sessionId),
        }),
      );
    }
  };
  const appendItem = (target: { workspaceId: string; sessionId: string }, item: object) => {
    const current = transcriptOf(target.workspaceId, target.sessionId);
    newChats.set(target.sessionId, {
      ...current,
      transcript: [...current.transcript, item as TranscriptItem],
    });
    publish();
    announce(target);
  };
  const finishRun = (
    target: { workspaceId: string; sessionId: string },
    how: "done" | "interrupted",
  ) => {
    if (sessionOf(target)?.status !== "running") return;
    if (how === "done") {
      appendItem(target, {
        kind: "message",
        id: `a-${++ids}`,
        role: "assistant",
        text: "Done. The change is in, and the tests pass.",
        createdAt: new Date().toISOString(),
      });
    } else {
      appendItem(target, {
        kind: "activity",
        id: `s-${++ids}`,
        label: "Stopped",
        createdAt: new Date().toISOString(),
      });
    }
    editSession(target, { status: "idle", runningSince: undefined, currentStep: "" });
    announce(target);
  };
  const startRun = (target: { workspaceId: string; sessionId: string }) => {
    editSession(target, {
      status: "running",
      runningSince: new Date().toISOString(),
      currentStep: "Reading the project",
    });
    setTimeout(() => finishRun(target, "done"), 2500);
  };

  // `-PegasusDemoStream <s>`: the running chat says one more thing every <s> seconds (a reply
  // streaming in), so the jump button's "N new" and the New divider can be tried.
  const streamEvery = Number(Settings.get("PegasusDemoStream") ?? 0);
  if (streamEvery > 0) {
    let line = 0;
    setInterval(() => {
      const target = { workspaceId: "pegasus", sessionId: "phone-design" };
      if (sessionOf(target)?.status !== "running") return;
      line += 1;
      appendItem(target, {
        kind: "message",
        id: `stream-${line}`,
        role: "assistant",
        text: `Progress note ${line}: another part of the overlay is done.`,
        createdAt: new Date().toISOString(),
      });
    }, streamEvery * 1000);
  }

  const invoke = (method: string, args: readonly unknown[]): unknown => {
    const target = args[0] as { workspaceId: string; sessionId: string };
    switch (method) {
      case "getAppVersion":
        return "1.1.2";
      case "getState":
        return state();
      case "selectSession":
        // Like the PC: only a change of selection sends a new transcript.
        if (
          selected.workspaceId === target.workspaceId &&
          selected.sessionId === target.sessionId &&
          announced
        ) {
          return null;
        }
        selected = target;
        announced = true;
        for (const send of streams) {
          send(
            frame({
              type: "selectedTranscriptChanged",
              transcript: transcriptOf(target.workspaceId, target.sessionId),
            }),
          );
        }
        return null;
      case "sendText": {
        // Like the PC: a follow-up during a run waits in the queue; a steer or an idle chat's message
        // goes into the transcript, and an idle chat starts a run that answers after 2.5 s.
        const text = String(args[0] ?? "");
        const options = (args[1] ?? {}) as { deliverAs?: string; attachments?: object[] };
        const at = new Date().toISOString();
        const chat = sessionOf(selected);
        if (chat?.status === "running" && options.deliverAs !== "steer") {
          queued = [
            ...queued,
            {
              id: `q-${++ids}`,
              mode: "followUp",
              text,
              ...(options.attachments ? { attachments: options.attachments } : {}),
              createdAt: at,
            },
          ];
          publish();
          return null;
        }
        appendItem(selected, {
          kind: "message",
          id: `u-${++ids}`,
          role: "user",
          text,
          ...(options.attachments ? { attachments: options.attachments } : {}),
          createdAt: at,
        });
        if (chat?.status !== "running") startRun(selected);
        return null;
      }
      case "cancelCurrentRun":
        // The PC confirms a stop a moment later.
        setTimeout(() => finishRun(target, "interrupted"), 1200);
        return null;
      case "removeQueuedComposerMessage":
        queued = queued.filter((message) => message.id !== args[0]);
        publish();
        return null;
      case "steerQueuedComposerMessage": {
        const message = queued.find((entry) => entry.id === args[0]);
        queued = queued.filter((entry) => entry.id !== args[0]);
        if (message) {
          appendItem(selected, {
            kind: "message",
            id: `u-${++ids}`,
            role: "user",
            text: message.text,
            createdAt: new Date().toISOString(),
          });
        } else publish();
        return null;
      }
      case "respondToHostUiRequest": {
        answered.add((args[2] as { requestId: string }).requestId);
        publish();
        return null;
      }
      case "getSelectedTranscript":
        return transcriptOf(selected.workspaceId, selected.sessionId);
      case "getTranscript":
        return transcriptOf(target.workspaceId, target.sessionId);
      case "setSessionPinned":
        return editSession(target, { pinnedAt: args[1] ? new Date().toISOString() : undefined });
      case "archiveSession":
        return editSession(target, { archivedAt: new Date().toISOString() });
      case "unarchiveSession":
        return editSession(target, { archivedAt: undefined });
      case "markSessionRead":
        return editSession(target, { hasUnseenUpdate: false });
      case "setDefaultModel":
        defaults = { ...defaults, provider: String(args[1]), modelId: String(args[2]) };
        publish();
        return state();
      case "setDefaultThinkingLevel":
        defaults = { ...defaults, thinkingLevel: String(args[1]) };
        publish();
        return state();
      case "loadWorkspaceRuntime":
        return state();
      case "startThread": {
        // Like the PC: a new chat in the project (or a worktree of it), selected in this view.
        const input = args[0] as {
          rootWorkspaceId: string;
          prompt?: string;
          provider?: string;
          modelId?: string;
          thinkingLevel?: string;
          attachments?: readonly object[];
        };
        // A worktree start whose first message mentions "fail worktree" fails the way the PC does:
        // it answers with the old selection and lastError, so the phone keeps the draft.
        const environment = (args[0] as { environment?: string }).environment;
        if (environment === "worktree" && /fail worktree/iu.test(input.prompt ?? "")) {
          return {
            ...state(),
            lastError: "git worktree add failed: 'main' is already checked out",
          };
        }
        const id = `new-${revision}`;
        const text = input.prompt || "Photo";
        const at = new Date().toISOString();
        workspaces = workspaces.map((workspace) =>
          workspace.id !== input.rootWorkspaceId
            ? workspace
            : {
                ...workspace,
                sessions: [
                  {
                    id,
                    title: text.split("\n")[0] ?? text,
                    updatedAt: at,
                    lastInteractedAt: at,
                    preview: "",
                    status: "running",
                    runningSince: at,
                    currentStep: "Reading the project",
                    hasUnseenUpdate: false,
                    config: {
                      provider: input.provider ?? defaults.provider,
                      modelId: input.modelId ?? defaults.modelId,
                      thinkingLevel: input.thinkingLevel ?? defaults.thinkingLevel,
                    },
                  } as WorkspaceRecord["sessions"][number],
                  ...workspace.sessions,
                ],
              },
        );
        selected = { workspaceId: input.rootWorkspaceId, sessionId: id };
        newChats.set(id, {
          workspaceId: input.rootWorkspaceId,
          sessionId: id,
          transcript: [
            {
              kind: "message",
              id: `${id}-1`,
              role: "user",
              // Like the PC: the photos stay on the message, so the chat shows them.
              text: input.prompt ?? "",
              ...(input.attachments?.length ? { attachments: input.attachments } : {}),
              createdAt: at,
            } as TranscriptItem,
          ],
        });
        publish();
        for (const send of streams) {
          send(
            frame({
              type: "selectedTranscriptChanged",
              transcript: transcriptOf(selected.workspaceId, selected.sessionId),
            }),
          );
        }
        return state();
      }
      case "setReviewFileReviewed": {
        const input = args[0] as { reviewId: string; fileId: string; reviewed: boolean };
        if (input.reviewed) reviewed.add(input.fileId);
        else reviewed.delete(input.fileId);
        return { state: "available", ...input };
      }
      case "getAccountLimits":
        return demoAccountLimits(now);
      case "getUsageReport":
        return demoUsageReport(now);
      case "getClaudeSlots":
        return [
          { slot: 1, signedIn: true, name: "georg", plan: "Max" },
          { slot: 2, signedIn: true, name: "work", plan: "Pro" },
        ];
      case "getTurnChanges":
        return demoTurns;
      case "getReview": {
        const review = demoReview((args[0] as { scope: { kind: string } }).scope.kind);
        return {
          ...review,
          files: review.files.map((file) => ({ ...file, reviewed: reviewed.has(file.id) })),
        };
      }
      case "getReviewFile":
        return {
          state: "available",
          reviewId: "r",
          fileId: "f",
          patch: demoPatch,
          coverage: { state: "complete", notes: [] },
        };
      case "getGitActions":
        return demoGit;
      default:
        // Sends, model changes, answers: accepted, with no visible effect in the demo.
        return null;
    }
  };

  // The stand-in /v1/ws: answers calls and pushes the PC's events like crates/pegasus-host/src/remote/ws.rs.
  const RealWebSocket = globalThis.WebSocket;
  let eventId = 0;
  class DemoSocket {
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    onclose: (() => void) | null = null;
    private listener: Listener | null = null;
    constructor() {
      setTimeout(() => {
        if (offline()) {
          this.onerror?.({});
          return;
        }
        this.onopen?.();
        const push: Listener = (event) =>
          this.receive({ type: "event", id: `demo-${++eventId}`, event: JSON.parse(event) });
        this.listener = push;
        streams.add(push);
        this.receive({ type: "ready", version: 1, resumed: false });
        push(frame({ type: "stateChanged", state: state() }));
        push(
          frame({
            type: "selectedTranscriptChanged",
            transcript: transcriptOf(selected.workspaceId, selected.sessionId),
          }),
        );
        // The PC goes away mid-stream when the offline window opens.
        const dropIn = offFrom ? offFrom * 1000 - (Date.now() - now) : 0;
        if (dropIn > 0) setTimeout(() => this.listener && this.drop(), dropIn);
      }, 120);
    }
    private receive(message: object) {
      this.onmessage?.({ data: JSON.stringify(message) });
    }
    private drop() {
      if (this.listener) streams.delete(this.listener);
      this.listener = null;
      this.onclose?.();
    }
    send(text: string) {
      if (offline() || !this.listener) return;
      const call = JSON.parse(text) as {
        type?: string;
        id?: number;
        method?: string;
        args?: unknown[];
        t?: number;
      };
      if (call.type === "ping") {
        this.receive({ type: "pong", t: call.t });
        return;
      }
      const result = invoke(call.method ?? "", call.args ?? []);
      setTimeout(() => this.receive({ type: "reply", id: call.id, result: result ?? null }), 30);
    }
    close() {
      if (this.listener) streams.delete(this.listener);
      this.listener = null;
    }
  }
  globalThis.WebSocket = function (url: string, ...rest: unknown[]) {
    if (url.startsWith(DEMO_URL.replace(/^http/u, "ws"))) return new DemoSocket();
    return new (RealWebSocket as unknown as new (...a: unknown[]) => unknown)(url, ...rest);
  } as unknown as typeof WebSocket;

  // The stand-in POST /v1/phone/atlas (crates/pegasus-host/src/remote.rs): a real built map page.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== `${DEMO_URL}/v1/phone/atlas`) return realFetch(input, init);
    const page: unknown = Settings.get("PegasusDemoAtlas");
    if (typeof page !== "string" || !page) {
      const message = "No demo map: launch with -PegasusDemoAtlas <url>.";
      return new Response(JSON.stringify({ error: { message } }), { status: 404 });
    }
    const html = await (await realFetch(page)).text();
    const files = html.split('"described":').length - 1;
    return new Response(JSON.stringify({ result: { html, files, reused: 0 } }), { status: 200 });
  }) as typeof fetch;
}

if (DEMO_ENABLED) installDemo();
