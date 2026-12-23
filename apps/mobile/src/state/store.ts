import { initialLiveState, reduceLive, type LiveInput, type LiveState } from "../api/live-state.ts";
import { Link, PegasusError, type LinkOptions, type StreamStatus } from "../api/link.ts";
import { decodeSnapshot, encodeSnapshot } from "../api/snapshot.ts";
import { gateStatus } from "../api/stream-status.ts";
import { TranscriptCache } from "../api/transcript-cache.ts";
import type {
  AccountLimits,
  DesktopAppState,
  Pairing,
  PendingDialogAnswer,
  SelectedTranscript,
  StartThreadInput,
} from "../api/types.ts";
import { startThreadFailure } from "../features/home/new-chat.ts";

/**
 * The phone's copy of the PC, outside React: one Link (api/link.ts), the reducer (api/live-state.ts)
 * and the recent transcripts. Screens read it through selectors (PegasusProvider.tsx usePegasus), so
 * a streamed token re-renders only what selects the transcript, and changes are published at most
 * once per frame however many events arrive in it.
 */
export interface ChatTarget {
  readonly workspaceId: string;
  readonly sessionId: string;
}

export interface PegasusView {
  /** undefined while the Keychain is read; null when this phone is not paired. */
  readonly pairing: Pairing | null | undefined;
  /** Why the last pegasus://pair link could not pair this phone. */
  readonly linkError: string | null;
  readonly status: StreamStatus;
  readonly state: DesktopAppState | null;
  readonly transcript: SelectedTranscript | null;
  /** The last transcript seen for a chat this session, drawn while the live one loads. */
  readonly cached: (target: ChatTarget) => SelectedTranscript | undefined;
}

export interface StoreDeps {
  readonly readSnapshot: () => Promise<string | null>;
  readonly writeSnapshot: (text: string) => Promise<void>;
  readonly forgetSnapshot: () => void;
  readonly savePairing: (pairing: Pairing) => Promise<void>;
  readonly forgetPairing: () => Promise<void>;
  readonly open?: LinkOptions["open"];
  readonly probe?: LinkOptions["probe"];
}

/** Disk writes wait this long after the last change, so a streaming run saves rarely. */
const SAVE_DEBOUNCE_MS = 3_000;

const nextFrame = (run: () => void) => {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
  else setTimeout(run, 16);
};

function isState(value: unknown): value is DesktopAppState {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { workspaces?: unknown }).workspaces) &&
    typeof (value as { revision?: unknown }).revision === "number"
  );
}

export function createStore(deps: StoreDeps) {
  const cache = new TranscriptCache();
  const cached = (t: ChatTarget) => cache.get(t.workspaceId, t.sessionId);
  let pairing: Pairing | null | undefined;
  let linkError: string | null = null;
  let status: StreamStatus = { state: "connecting" };
  let live: LiveState = initialLiveState;
  let view: PegasusView = { pairing, linkError, status, state: null, transcript: null, cached };
  const listeners = new Set<() => void>();
  let scheduled = false;
  /** Everything owned by the current pairing; replaced by the next one. */
  let session: { link: Link; stop: () => void } | null = null;

  const flush = () => {
    scheduled = false;
    view = { pairing, linkError, status, state: live.state, transcript: live.transcript, cached };
    for (const listener of listeners) listener();
  };
  const changed = () => {
    if (scheduled) return;
    scheduled = true;
    nextFrame(flush);
  };

  const link = (): Link => {
    if (!session) throw new PegasusError("This phone is not paired.", "unpaired");
    return session.link;
  };

  const start = (paired: Pairing) => {
    let active = true;
    let saveTimer: ReturnType<typeof setTimeout> | undefined;
    let pullingState = false;
    const save = () => {
      saveTimer = undefined;
      if (!active) return;
      void deps.writeSnapshot(
        encodeSnapshot(paired.url, { state: live.state, transcripts: cache.all() }),
      );
    };
    const feed = (input: LiveInput) => {
      if (!active) return;
      const before = live;
      const result = reduceLive(before, input);
      live = result.live;
      cache.remember(live.transcript);
      if (live !== before) changed();
      if (
        input.kind !== "restored" &&
        (live.state !== before.state || live.transcript !== before.transcript)
      ) {
        saveTimer ??= setTimeout(save, SAVE_DEBOUNCE_MS);
      }
      if (result.pullTranscript) {
        l.call<SelectedTranscript | null>("getSelectedTranscript")
          .then((transcript) => feed({ kind: "pulledTranscript", transcript }))
          .catch(() => undefined);
      }
      if (result.pullState && !pullingState) {
        pullingState = true;
        l.call<unknown>("getState")
          .then((state) => {
            if (isState(state)) feed({ kind: "pulledState", state });
            // The PC sends whole states again after a getState until asked.
            l.call("useStatePatches").catch(() => undefined);
          })
          .catch(() => undefined)
          .finally(() => {
            pullingState = false;
          });
      }
    };
    // A reconnect that is live again within a few seconds is not shown (stream-status.ts).
    const gate = gateStatus((next) => {
      if (!active) return;
      status = next;
      changed();
    });
    const l = new Link(paired, {
      onEvent: (event) => feed({ kind: "event", event }),
      onStatus: (next) => {
        // A stream that is not resumed starts over with a whole state: that state is a new baseline.
        if (next.state === "live" && !next.resumed) {
          feed({ kind: "streamOpened" });
          // Patches instead of whole states (an older PC refuses; whole states then).
          l.call("useStatePatches").catch(() => undefined);
        }
        gate.push(next);
      },
      ...(deps.open ? { open: deps.open } : {}),
      ...(deps.probe ? { probe: deps.probe } : {}),
    });
    // The last home list and opened chats, from disk: drawn at once, replaced when the PC answers.
    void deps.readSnapshot().then((text) => {
      const snapshot = active ? decodeSnapshot(paired.url, text) : null;
      if (!snapshot) return;
      for (const t of snapshot.transcripts) {
        if (!cache.get(t.workspaceId, t.sessionId)) cache.remember(t);
      }
      if (snapshot.state) feed({ kind: "restored", state: snapshot.state });
      else changed();
    });
    return {
      link: l,
      feed,
      stop: () => {
        active = false;
        if (saveTimer) clearTimeout(saveTimer);
        gate.stop();
        l.stop();
        cache.clear();
        live = initialLiveState;
        status = { state: "connecting" };
        changed();
      },
    };
  };
  let feedCurrent: (input: LiveInput) => void = () => undefined;

  /** Runs a call that returns the PC's state after it, and shows that state at once. */
  const act = async (method: string, ...args: readonly unknown[]) => {
    const result = await link().call<unknown>(method, args);
    if (!isState(result)) return null;
    feedCurrent({ kind: "actionState", state: result });
    return result;
  };

  /** Proves an address and key work: the link goes live and answers getAppVersion. */
  const verify = (next: Pairing) =>
    new Promise<void>((resolve, reject) => {
      const probe: Link = new Link(next, {
        onEvent: () => undefined,
        onStatus: (s) => {
          if (s.state === "live") {
            probe
              .call("getAppVersion")
              .then(() => resolve(), reject)
              .finally(() => probe.stop());
          } else if (s.state === "retrying" || s.state === "revoked") {
            probe.stop();
            reject(
              new PegasusError(s.reason, s.state === "revoked" ? "unauthorized" : "unreachable"),
            );
          }
        },
        ...(deps.open ? { open: deps.open } : {}),
        ...(deps.probe ? { probe: deps.probe } : {}),
      });
    });

  const store = {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    get: (): PegasusView => view,
    /** Sets the pairing read from the Keychain or just saved; starts or stops the link. */
    setPairing: (next: Pairing | null) => {
      session?.stop();
      session = null;
      feedCurrent = () => undefined;
      pairing = next;
      if (next) {
        const started = start(next);
        session = started;
        feedCurrent = started.feed;
      }
      changed();
    },
    setLinkError: (message: string | null) => {
      linkError = message;
      changed();
    },
    /** Back in the foreground or the network changed: prove the link or replace it now. */
    wake: () => session?.link.check(),
    pair: async (next: Pairing) => {
      await verify(next);
      await deps.savePairing(next);
      store.setPairing(next);
    },
    forget: async () => {
      await deps.forgetPairing();
      deps.forgetSnapshot();
      store.setPairing(null);
    },
    /** Pulls the whole state now (pull to refresh) and reconnects a link that is waiting to retry. */
    refresh: async () => {
      if (status.state !== "live") session?.link.reconnect();
      const state = await link().call<unknown>("getState");
      if (isState(state)) feedCurrent({ kind: "pulledState", state });
      store.askForPatches();
    },
    /** The PC sends whole states again after any getState, also one it relays for the project map. */
    askForPatches: () => {
      session?.link.call("useStatePatches").catch(() => undefined);
    },
    /** Opens the chat in this phone's own view on the PC; the transcript then streams in. */
    openChat: async (target: ChatTarget) => {
      const l = link();
      // The chat's own transcript, without waiting for the selection to stream it.
      l.call<SelectedTranscript | null>("getTranscript", [target])
        .then((transcript) => {
          if (!transcript) return;
          const shown = live.transcript;
          // Never over this chat's live copy, which may already be newer.
          if (shown?.workspaceId === target.workspaceId && shown.sessionId === target.sessionId)
            return;
          cache.remember(transcript);
          changed();
        })
        .catch(() => undefined);
      // Selected in this phone's own view on the PC: sendText, the queue and the stream follow it.
      await l.call("selectSession", [target]);
    },
    /** Any other remote method; writes are sent once (see Link.call). */
    call: <T>(method: string, args: readonly unknown[] = [], key?: string) =>
      link().call<T>(method, args, key),
    stop: (target: ChatTarget) =>
      link()
        .call("cancelCurrentRun", [target])
        .then(() => undefined),
    answer: (target: ChatTarget, response: PendingDialogAnswer) =>
      link()
        .call("respondToHostUiRequest", [target.workspaceId, target.sessionId, response])
        .then(() => undefined),
    removeQueued: (id: string) =>
      link()
        .call("removeQueuedComposerMessage", [id])
        .then(() => undefined),
    steerQueued: (id: string) =>
      link()
        .call("steerQueuedComposerMessage", [id])
        .then(() => undefined),
    setPinned: (t: ChatTarget, pinned: boolean) =>
      act("setSessionPinned", t, pinned).then(() => undefined),
    archive: (t: ChatTarget) => act("archiveSession", t).then(() => undefined),
    unarchive: (t: ChatTarget) => act("unarchiveSession", t).then(() => undefined),
    markRead: (t: ChatTarget) => act("markSessionRead", t).then(() => undefined),
    /** Asks the PC to load a project's models; they arrive in `runtimeByWorkspace`. */
    loadRuntime: (workspaceId: string) => act("loadWorkspaceRuntime", workspaceId),
    /** Starts a chat in this phone's view and returns it (the PC selects the new chat). */
    startThread: async (input: StartThreadInput): Promise<ChatTarget> => {
      const state = await act("startThread", input);
      const failure = startThreadFailure(state);
      if (!state || failure) {
        throw new PegasusError(
          failure ?? "The PC started the chat but did not open it.",
          state?.lastError ? "start_failed" : "no_session",
        );
      }
      return { workspaceId: state.selectedWorkspaceId, sessionId: state.selectedSessionId };
    },
    accountLimits: () => link().call<readonly AccountLimits[]>("getAccountLimits"),
  };
  return store;
}

export type PegasusStore = ReturnType<typeof createStore>;
