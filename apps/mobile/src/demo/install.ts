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
 * own calls at the network boundary (fetch for /v1/invoke, XMLHttpRequest for /v1/events), so
 * the real provider, client and screens run unchanged. It is compiled in only when the bundle is
 * built with EXPO_PUBLIC_PEGASUS_DEMO=1 (Expo inlines the variable); release builds and published
 * updates never set it, so there it is off. Pair with the launch argument
 * `-PegasusPairingLink <DEMO_PAIRING_LINK>`; `-PegasusDemoScreen Chat|Review|Settings|NewChat|Usage`
 * opens a screen and `-PegasusDemoOverlay menu|sheet|confirm` shows a floating layer on it.
 * `-PegasusDemoAgents 1` gives the main chat 16 subagents and an hour of history.
 * `-PegasusDemoOffline <from>,<to>` drops the stand-in PC between those seconds after launch (the
 * stream breaks and every call fails), so an end-to-end run sees offline and reconnecting.
 * `-PegasusDemoStream <s>` adds a line to the running chat every <s> seconds.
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
  const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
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

  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(DEMO_URL)) return realFetch(input, init);
    if (offline()) throw new TypeError("Network request failed");
    const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; args?: unknown[] };
    const result = invoke(body.method, body.args ?? []);
    return new Response(JSON.stringify({ result }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const RealXhr = globalThis.XMLHttpRequest;
  class DemoEventStream {
    status = 0;
    responseText = "";
    onprogress: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    onload: (() => void) | null = null;
    private listener: Listener | null = null;
    open() {}
    setRequestHeader() {}
    send() {
      if (offline()) {
        setTimeout(() => this.onerror?.(), 300);
        return;
      }
      this.status = 200;
      // The PC goes away mid-stream when the offline window opens.
      if (offFrom) {
        const dropIn = offFrom * 1000 - (Date.now() - now);
        if (dropIn > 0) {
          setTimeout(() => {
            if (!this.listener) return;
            streams.delete(this.listener);
            this.listener = null;
            this.onerror?.();
          }, dropIn);
        }
      }
      const push: Listener = (chunk) => {
        this.responseText += chunk;
        this.onprogress?.();
      };
      this.listener = push;
      streams.add(push);
      setTimeout(() => {
        push("event: ready\ndata: {}\n\n");
        push(frame({ type: "stateChanged", state: state() }));
        push(
          frame({
            type: "selectedTranscriptChanged",
            transcript: transcriptOf(selected.workspaceId, selected.sessionId),
          }),
        );
      }, 120);
    }
    abort() {
      if (this.listener) streams.delete(this.listener);
      this.listener = null;
      this.onabort?.();
    }
  }
  const DemoXhr = function (this: unknown) {
    const real = new RealXhr();
    let demo: DemoEventStream | null = null;
    return new Proxy(real, {
      get(target, key) {
        if (key === "open") {
          return (method: string, url: string, ...rest: unknown[]) => {
            if (url.startsWith(DEMO_URL)) {
              demo = new DemoEventStream();
              return undefined;
            }
            return (target.open as (...a: unknown[]) => void)(method, url, ...rest);
          };
        }
        const source = (demo ?? target) as unknown as Record<PropertyKey, unknown>;
        const value = source[key];
        return typeof value === "function" ? (value as () => void).bind(source) : value;
      },
      set(target, key, value) {
        ((demo ?? target) as unknown as Record<PropertyKey, unknown>)[key] = value;
        return true;
      },
    });
  } as unknown as typeof XMLHttpRequest;
  globalThis.XMLHttpRequest = DemoXhr;
}

if (DEMO_ENABLED) installDemo();
