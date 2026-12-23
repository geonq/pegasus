import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type {
  AppView,
  DesktopAppState,
  SelectedTranscriptRecord,
  SessionTranscriptDelta,
  WorkspaceSessionTarget,
} from "../../contracts/desktop-state";
import type { PiDesktopApi } from "../../contracts/ipc";
import { DesktopStateReplica } from "../../contracts/state-replica";
import { TranscriptFollower } from "./transcript-follower";

export type HydrationOperation = "state" | "selected-transcript";

export type StateHydrationFailure =
  { readonly code: "bridge-unavailable" } | { readonly code: "state-request-failed" };

export type TranscriptHydrationFailure = {
  readonly code: "selected-transcript-request-failed";
};

export type DesktopHydrationFailure = StateHydrationFailure | TranscriptHydrationFailure;

export type TranscriptHydrationView =
  | { readonly kind: "loading" }
  | {
      readonly kind: "failed";
      readonly failure: TranscriptHydrationFailure;
      readonly retrying: boolean;
    }
  | {
      readonly kind: "ready";
      readonly record: SelectedTranscriptRecord | null;
    };

export type DesktopAppView =
  | { readonly kind: "loading" }
  | {
      readonly kind: "failed";
      readonly failure: StateHydrationFailure;
      readonly retrying: boolean;
    }
  | {
      readonly kind: "ready";
      readonly snapshot: DesktopAppState;
      readonly transcript: TranscriptHydrationView;
    };

export type HydrationTarget = "state" | "selected-transcript";

export interface DesktopHydrationModel {
  readonly nextAttemptId: number;
  readonly bridgeMissing: boolean;
  readonly liveSnapshot: DesktopAppState | null;
  readonly stateInFlightId: number | null;
  readonly stateFailed: boolean;
  readonly transcriptInFlightId: number | null;
  readonly transcriptFailed: boolean;
  readonly transcriptSettled: boolean;
  readonly transcriptRecord: SelectedTranscriptRecord | null;
  readonly receivedPushedTranscript: boolean;
}

export type DesktopHydrationEvent =
  | { readonly type: "bridge-missing" }
  | { readonly type: "bridge-present" }
  | { readonly type: "state-pull-started"; readonly attemptId: number }
  | {
      readonly type: "state-pull-succeeded";
      readonly attemptId: number;
      readonly state: DesktopAppState;
    }
  | { readonly type: "state-pull-failed"; readonly attemptId: number }
  | { readonly type: "state-pushed"; readonly state: DesktopAppState }
  | { readonly type: "state-patched"; readonly snapshot: DesktopAppState | null }
  | { readonly type: "transcript-pull-started"; readonly attemptId: number }
  | {
      readonly type: "transcript-pull-succeeded";
      readonly attemptId: number;
      readonly record: SelectedTranscriptRecord | null;
    }
  | { readonly type: "transcript-pull-failed"; readonly attemptId: number }
  | { readonly type: "transcript-pushed"; readonly record: SelectedTranscriptRecord | null }
  | { readonly type: "transcript-delta-pushed"; readonly delta: SessionTranscriptDelta };

export interface DesktopAppSession {
  readonly view: DesktopAppView;
  readonly snapshot: DesktopAppState | null;
  readonly selectedTranscript: SelectedTranscriptRecord | null;
  readonly setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>;
  readonly retry: () => void;
  readonly relaunch: () => void;
  readonly canRelaunch: boolean;
}

/**
 * Classify by failed capability only. The cause is accepted so callers can log it,
 * but it is never copied into the returned value.
 */
export function classifyHydrationFailure(
  operation: "state",
  cause: unknown,
): Extract<DesktopHydrationFailure, { readonly code: "state-request-failed" }>;
export function classifyHydrationFailure(
  operation: "selected-transcript",
  cause: unknown,
): TranscriptHydrationFailure;
export function classifyHydrationFailure(
  operation: HydrationOperation,
  cause: unknown,
): DesktopHydrationFailure {
  void cause;
  if (operation === "state") {
    return { code: "state-request-failed" };
  }
  return { code: "selected-transcript-request-failed" };
}

export function initialDesktopHydrationModel(): DesktopHydrationModel {
  return {
    nextAttemptId: 1,
    bridgeMissing: false,
    liveSnapshot: null,
    stateInFlightId: null,
    stateFailed: false,
    transcriptInFlightId: null,
    transcriptFailed: false,
    transcriptSettled: false,
    transcriptRecord: null,
    receivedPushedTranscript: false,
  };
}

/**
 * The view the user switched to while main has not confirmed it yet. Snapshots that arrive in the
 * meantime (a running chat publishes many) keep showing it instead of flicking back.
 */
let pendingActiveView: { readonly view: AppView; readonly id: number } | undefined;
let nextPendingViewId = 0;

function withPendingView(state: DesktopAppState): DesktopAppState {
  return pendingActiveView && state.activeView !== pendingActiveView.view
    ? { ...state, activeView: pendingActiveView.view }
    : state;
}

function mergeLiveSnapshot(
  current: DesktopAppState | null,
  incoming: DesktopAppState,
): DesktopAppState {
  return current && incoming.revision < current.revision ? current : withPendingView(incoming);
}

function selectedSessionKey(snapshot: DesktopAppState | null): string {
  if (!snapshot) {
    return "";
  }
  return `${snapshot.selectedWorkspaceId}:${snapshot.selectedSessionId}`;
}

function transcriptMatchesSnapshot(
  record: SelectedTranscriptRecord | null,
  snapshot: DesktopAppState | null,
): boolean {
  return Boolean(
    record &&
    snapshot &&
    record.workspaceId === snapshot.selectedWorkspaceId &&
    record.sessionId === snapshot.selectedSessionId,
  );
}

function applyTranscriptDelta(
  current: SelectedTranscriptRecord | null,
  delta: SessionTranscriptDelta,
): SelectedTranscriptRecord | null {
  // A delta patches the record this window already has; without one it cannot stand alone.
  if (
    delta.version !== 1 ||
    !current ||
    current.workspaceId !== delta.workspaceId ||
    current.sessionId !== delta.sessionId
  )
    return null;
  const transcript = [...current.transcript];
  for (const patch of delta.patches) {
    if (patch.type === "append") transcript.push(patch.item);
    else if (patch.type === "remove") {
      const index = transcript.findIndex((item) => item.id === patch.id);
      if (index >= 0) transcript.splice(index, 1);
    } else {
      const index = transcript.findIndex((item) => item.id === patch.id);
      if (index >= 0) transcript[index] = patch.item;
      else transcript.push(patch.item);
    }
  }
  // Appends on top of a record that already had the row (after a pull) must not duplicate it.
  if (new Set(transcript.map((item) => item.id)).size !== transcript.length) return null;
  // Keep every other field of the record (schema info and the like); only rows change.
  return { ...current, transcript };
}

function withLiveSnapshot(
  current: DesktopHydrationModel,
  next: DesktopAppState | null,
): DesktopHydrationModel {
  // The first snapshot (or a cleared one) is not a user session switch. Dual-lane
  // hydrate can settle the transcript before state, and those tests keep the record.
  if (!current.liveSnapshot || !next) {
    return { ...current, liveSnapshot: next };
  }
  const selectionChanged = selectedSessionKey(current.liveSnapshot) !== selectedSessionKey(next);
  if (!selectionChanged) {
    return { ...current, liveSnapshot: next };
  }
  if (transcriptMatchesSnapshot(current.transcriptRecord, next)) {
    return {
      ...current,
      liveSnapshot: next,
      transcriptFailed: false,
      transcriptSettled: true,
      transcriptInFlightId: null,
    };
  }
  return {
    ...current,
    liveSnapshot: next,
    transcriptFailed: false,
    transcriptSettled: false,
    transcriptRecord: null,
    receivedPushedTranscript: false,
    transcriptInFlightId: null,
  };
}

export function reduceDesktopHydration(
  current: DesktopHydrationModel,
  event: DesktopHydrationEvent,
): DesktopHydrationModel {
  switch (event.type) {
    case "bridge-missing":
      return { ...current, bridgeMissing: true };
    case "bridge-present":
      return { ...current, bridgeMissing: false };
    case "state-pull-started":
      return {
        ...current,
        nextAttemptId: current.nextAttemptId + 1,
        stateInFlightId: event.attemptId,
      };
    case "state-pull-succeeded":
      if (current.stateInFlightId !== event.attemptId) {
        return current;
      }
      return {
        ...withLiveSnapshot(current, mergeLiveSnapshot(current.liveSnapshot, event.state)),
        stateInFlightId: null,
        stateFailed: false,
      };
    case "state-pull-failed":
      if (current.stateInFlightId !== event.attemptId) {
        return current;
      }
      return {
        ...current,
        stateInFlightId: null,
        stateFailed: current.liveSnapshot === null,
      };
    case "state-pushed":
      return {
        ...withLiveSnapshot(current, mergeLiveSnapshot(current.liveSnapshot, event.state)),
        stateFailed: false,
      };
    case "state-patched":
      return withLiveSnapshot(current, event.snapshot);
    case "transcript-pull-started":
      return {
        ...current,
        nextAttemptId: current.nextAttemptId + 1,
        transcriptInFlightId: event.attemptId,
        // why: only a push that arrives during this pull is newer than its result.
        receivedPushedTranscript: false,
      };
    case "transcript-pull-succeeded":
      if (current.transcriptInFlightId !== event.attemptId) {
        return current;
      }
      if (current.receivedPushedTranscript) {
        return {
          ...current,
          transcriptInFlightId: null,
          transcriptFailed: false,
          transcriptSettled: true,
        };
      }
      return {
        ...current,
        transcriptInFlightId: null,
        transcriptFailed: false,
        transcriptSettled: true,
        transcriptRecord: event.record,
      };
    case "transcript-pull-failed":
      if (current.transcriptInFlightId !== event.attemptId) {
        return current;
      }
      if (current.receivedPushedTranscript || current.transcriptRecord) {
        return {
          ...current,
          transcriptInFlightId: null,
          transcriptFailed: false,
          transcriptSettled: true,
        };
      }
      return {
        ...current,
        transcriptInFlightId: null,
        transcriptFailed: true,
        transcriptSettled: true,
      };
    case "transcript-pushed":
      return {
        ...current,
        receivedPushedTranscript: true,
        transcriptFailed: false,
        transcriptSettled: true,
        transcriptRecord: event.record,
      };
    case "transcript-delta-pushed": {
      const record = applyTranscriptDelta(current.transcriptRecord, event.delta);
      return record
        ? {
            ...current,
            receivedPushedTranscript: true,
            transcriptSettled: true,
            transcriptRecord: record,
          }
        : current;
    }
  }
}

function deriveTranscriptView(model: DesktopHydrationModel): TranscriptHydrationView {
  if (model.transcriptFailed) {
    return {
      kind: "failed",
      failure: { code: "selected-transcript-request-failed" },
      retrying: model.transcriptInFlightId !== null,
    };
  }
  if (model.transcriptSettled || model.receivedPushedTranscript) {
    return { kind: "ready", record: model.transcriptRecord };
  }
  return { kind: "loading" };
}

export function deriveDesktopAppView(model: DesktopHydrationModel): DesktopAppView {
  if (model.bridgeMissing && model.liveSnapshot === null) {
    return {
      kind: "failed",
      failure: { code: "bridge-unavailable" },
      retrying: false,
    };
  }
  if (model.liveSnapshot) {
    return {
      kind: "ready",
      snapshot: model.liveSnapshot,
      transcript: deriveTranscriptView(model),
    };
  }
  if (model.stateFailed) {
    return {
      kind: "failed",
      failure: { code: "state-request-failed" },
      retrying: model.stateInFlightId !== null,
    };
  }
  return { kind: "loading" };
}

export function retryableHydrationTargets(
  model: DesktopHydrationModel,
): readonly HydrationTarget[] {
  if (model.bridgeMissing) {
    return [];
  }
  const targets: HydrationTarget[] = [];
  if (model.liveSnapshot === null && model.stateInFlightId === null) {
    targets.push("state");
  }
  if (model.transcriptInFlightId === null && (model.transcriptFailed || !model.transcriptSettled)) {
    targets.push("selected-transcript");
  }
  return targets;
}

function createInitialHydrationModel(): DesktopHydrationModel {
  const initial = initialDesktopHydrationModel();
  if (typeof window === "undefined" || window.piApp) {
    return initial;
  }
  return reduceDesktopHydration(initial, { type: "bridge-missing" });
}

export function useDesktopAppState(): DesktopAppSession {
  const [model, setModel] = useState<DesktopHydrationModel>(createInitialHydrationModel);
  const modelRef = useRef(model);
  // Main pushes one full state and then patches; the replica rebuilds the state and says when a
  // patch did not fit and the full state has to be pulled again.
  const replicaRef = useRef<DesktopStateReplica | null>(null);
  replicaRef.current ??= new DesktopStateReplica();

  const apply = useCallback((event: DesktopHydrationEvent) => {
    const next = reduceDesktopHydration(modelRef.current, event);
    modelRef.current = next;
    setModel(next);
  }, []);

  const pullState = useCallback(
    (api: PiDesktopApi) => {
      const attemptId = modelRef.current.nextAttemptId;
      apply({ type: "state-pull-started", attemptId });
      void api.getState().then(
        (state) => {
          const replica = replicaRef.current;
          const again = replica?.pulled(state) === "resync";
          apply({ type: "state-pull-succeeded", attemptId, state: replica?.state ?? state });
          if (again) pullState(api);
        },
        (error: unknown) => {
          console.error(
            "[renderer] getState failed",
            classifyHydrationFailure("state", error),
            error,
          );
          apply({ type: "state-pull-failed", attemptId });
        },
      );
    },
    [apply],
  );

  const pullTranscript = useCallback(
    (api: PiDesktopApi): Promise<boolean> => {
      const attemptId = modelRef.current.nextAttemptId;
      apply({ type: "transcript-pull-started", attemptId });
      return api.getSelectedTranscript().then(
        (record) => {
          apply({ type: "transcript-pull-succeeded", attemptId, record });
          return true;
        },
        (error: unknown) => {
          console.error(
            "[renderer] getSelectedTranscript failed",
            classifyHydrationFailure("selected-transcript", error),
            error,
          );
          apply({ type: "transcript-pull-failed", attemptId });
          return false;
        },
      );
    },
    [apply],
  );

  useEffect(() => {
    let active = true;
    const api = window.piApp;
    if (!api) {
      apply({ type: "bridge-missing" });
      return undefined;
    }

    apply({ type: "bridge-present" });

    const unsubscribeState = api.onStateChanged((update) => {
      const replica = replicaRef.current;
      if (!active || !replica) return;
      if (replica.push(update) === "resync") {
        // Goes to logs/events.ndjson as renderer.warn: a patch that did not fit is a sync bug.
        const patch = "baseRevision" in update ? update : undefined;
        console.warn(
          `[state] patch did not fit (seq ${patch?.sequence ?? 0}, base ${patch?.baseRevision ?? "-"}, ` +
            `held ${replica.state?.revision ?? "none"}); pulling a full state`,
        );
        pullState(api);
      } else if (replica.state) {
        apply({ type: "state-pushed", state: replica.state });
      }
    });
    const follower = new TranscriptFollower({
      apply: (delta) => {
        if (!applyTranscriptDelta(modelRef.current.transcriptRecord, delta)) return false;
        apply({ type: "transcript-delta-pushed", delta });
        return true;
      },
      pull: () => (active ? pullTranscript(api) : Promise.resolve(false)),
    });
    const unsubscribeDelta = api.onSessionTranscriptDelta((delta) => {
      if (active) follower.receive(delta);
    });
    const unsubscribeTranscript = api.onSelectedTranscriptChanged((record) => {
      if (active) {
        follower.restarted();
        apply({ type: "transcript-pushed", record });
      }
    });

    pullState(api);
    pullTranscript(api).catch((error: unknown) => console.error("[transcript] pull failed", error));

    return () => {
      active = false;
      unsubscribeState();
      unsubscribeTranscript();
      unsubscribeDelta();
    };
  }, [apply, pullState, pullTranscript]);

  const setSnapshot = useCallback<Dispatch<SetStateAction<DesktopAppState | null>>>((update) => {
    const from = modelRef.current.liveSnapshot;
    const next = typeof update === "function" ? update(from) : update;
    if (next === from) {
      return;
    }
    if (next) replicaRef.current?.adopt(next);
    const reduced = reduceDesktopHydration(modelRef.current, {
      type: "state-patched",
      snapshot: next,
    });
    modelRef.current = reduced;
    setModel(reduced);
  }, []);

  const retry = useCallback(() => {
    const api = window.piApp;
    if (!api) {
      apply({ type: "bridge-missing" });
      return;
    }
    apply({ type: "bridge-present" });
    const targets = retryableHydrationTargets(modelRef.current);
    if (targets.includes("state")) {
      pullState(api);
    }
    if (targets.includes("selected-transcript")) {
      pullTranscript(api).catch((error: unknown) =>
        console.error("[transcript] pull failed", error),
      );
    }
  }, [apply, pullState, pullTranscript]);

  const relaunch = useCallback(() => {
    const api = window.piApp;
    if (!api) {
      return;
    }
    api.relaunchApplication().catch((error: unknown) => {
      console.error("[renderer] relaunchApplication failed", error);
    });
  }, []);

  return {
    view: deriveDesktopAppView(model),
    snapshot: model.liveSnapshot,
    selectedTranscript: model.transcriptRecord,
    setSnapshot,
    retry,
    relaunch,
    canRelaunch: Boolean(typeof window !== "undefined" && window.piApp) && !model.bridgeMissing,
  };
}

/**
 * Never let a state snapshot with a lower revision overwrite a newer one. IPC
 * responses race the pushed state-changed events: a response is built when the
 * handler returns, but concurrent session events can bump the state (and get
 * pushed) before the response crosses the IPC boundary. Applying the stale
 * response unguarded would silently roll the UI back — e.g. a /name rename
 * right after an aborted run lost its title this way.
 */
export function applySnapshotIfNewer(
  setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>,
  incoming: DesktopAppState,
): void {
  setSnapshot((current) => mergeLiveSnapshot(current, incoming));
}

/**
 * Shows `view` at once and lets main catch up. A view switch used to wait for main's reply, which
 * for a remote client carries the whole app state over the network and took seconds.
 */
export function switchActiveView(
  setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>,
  action: () => Promise<DesktopAppState>,
  view: AppView,
) {
  const id = ++nextPendingViewId;
  pendingActiveView = { view, id };
  setSnapshot((current) =>
    current && current.activeView !== view
      ? { ...current, activeView: view, lastError: undefined }
      : current,
  );
  return updateSnapshot(setSnapshot, () =>
    action().finally(() => {
      if (pendingActiveView?.id === id) pendingActiveView = undefined;
    }),
  );
}

export function switchSession(
  setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>,
  api: Pick<PiDesktopApi, "openChatNow" | "selectSession">,
  target: WorkspaceSessionTarget,
) {
  const shown = api.openChatNow?.(target);
  if (shown) {
    pendingActiveView = undefined;
    setSnapshot((current) => (current ? { ...current, ...shown } : current));
  }
  return updateSnapshot(setSnapshot, () => api.selectSession(target));
}

export function updateSnapshot(
  setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>,
  action: () => Promise<DesktopAppState>,
) {
  return action()
    .then((state) => {
      applySnapshotIfNewer(setSnapshot, state);
      return state;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      setSnapshot((current) => (current ? { ...current, lastError: message } : current));
      // Keep the rejection so callers do not run success-only actions such as clearing drafts.
      throw error;
    });
}
