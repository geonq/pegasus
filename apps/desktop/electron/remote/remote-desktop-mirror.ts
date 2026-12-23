import type {
  DesktopAppState,
  SelectedTranscriptRecord,
  SessionRecord,
} from "../../contracts/desktop-state";
import { applyDesktopStatePatch, type DesktopStatePatch } from "../../contracts/state-patch";
import type { RemoteDesktopEvent } from "./remote-desktop-protocol";
import { applyTranscriptDelta, type SessionTranscriptDelta } from "./remote-state-delta";

const MAX_TRANSCRIPTS = 24;
const PREFETCHED_CHATS = 12;
const PREFETCH_DELAY_MS = 1_500;
const PREFETCH_PAUSE_MS = 250;
const BASELINE_WAIT_MS = 3_000;

export interface RemoteDesktopTransport {
  invoke(method: unknown, args: unknown): Promise<unknown>;
  subscribe(listener: (event: RemoteDesktopEvent) => void): () => void;
  onReady(listener: () => void): () => void;
}

interface KeptTranscript {
  readonly record: SelectedTranscriptRecord;
  readonly stamp: string | undefined;
}

type Target = { readonly workspaceId: string; readonly sessionId: string };

const keyOf = (target: Target) => `${target.workspaceId}\0${target.sessionId}`;

export class RemoteDesktopMirror {
  private readonly listeners = new Set<(event: RemoteDesktopEvent) => void>();
  private readonly transcripts = new Map<string, KeptTranscript>();
  private state: DesktopAppState | null = null;
  private revisionOffset = 0;
  private fresh = true;
  private freshTranscript = true;
  private statePull: DesktopStatePatch[] | null = null;
  private transcript: SelectedTranscriptRecord | null = null;
  private transcriptSynced = false;
  private transcriptSequence: number | null = null;
  private transcriptPull: { again: boolean } | null = null;
  private prefetchTimer: ReturnType<typeof setTimeout> | undefined;
  private prefetching = false;
  private closed = false;
  private resolveBaseline!: () => void;
  private readonly baseline = new Promise<void>((resolve) => {
    this.resolveBaseline = resolve;
  });

  constructor(private readonly transport: RemoteDesktopTransport) {
    transport.onReady(() => {
      this.fresh = true;
      this.freshTranscript = true;
      this.askForPatches();
    });
    transport.subscribe((event) => this.receive(event));
  }

  subscribe(listener: (event: RemoteDesktopEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  currentState(): DesktopAppState | null {
    return this.state;
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.prefetchTimer);
    this.listeners.clear();
  }

  async invoke(method: unknown, args: unknown): Promise<unknown> {
    if (method === "getState") {
      if (!this.state) await this.waitForBaseline();
      if (this.state) return this.state;
    }
    if (method === "getSelectedTranscript" && this.transcriptSynced) return this.transcript;
    if (method === "getTranscript" && Array.isArray(args)) {
      const target = args[0] as Target;
      const kept = this.transcripts.get(keyOf(target));
      return kept ? kept.record : this.fetchTranscript(target);
    }
    const result = await this.transport.invoke(method, args);
    if (method === "getState") this.askForPatches();
    if (isState(result)) return this.rebased(result);
    const nested = (result as { readonly state?: unknown } | null)?.state;
    return isState(nested) ? { ...(result as object), state: this.rebased(nested) } : result;
  }

  private askForPatches(): void {
    // why: a PC on an older version refuses this and keeps sending whole states.
    this.transport.invoke("useStatePatches", []).catch(() => undefined);
  }

  private async waitForBaseline(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.baseline,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, BASELINE_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  private rebased(state: DesktopAppState): DesktopAppState {
    return this.revisionOffset === 0
      ? state
      : { ...state, revision: state.revision + this.revisionOffset };
  }

  private receive(event: RemoteDesktopEvent): void {
    switch (event.type) {
      case "stateChanged":
        return this.receiveState(event.state);
      case "statePatch":
        return this.receivePatch(event.patch);
      case "selectedTranscriptChanged":
        // why: a new stream starts from a snapshot, but the PC keeps counting its deltas.
        this.transcriptSequence = this.freshTranscript ? null : 0;
        this.freshTranscript = false;
        return this.takeTranscript(event.transcript);
      case "sessionTranscriptDelta":
        return this.receiveDelta(event.delta);
      default:
        return this.emit(event);
    }
  }

  private receiveState(state: DesktopAppState): void {
    // why: the PC counts revisions from 1 again after a restart; windows only accept rising ones.
    if (this.fresh && this.state && state.revision + this.revisionOffset < this.state.revision)
      this.revisionOffset = this.state.revision + 1 - state.revision;
    this.fresh = false;
    this.takeState(this.rebased(state));
  }

  private takeState(state: DesktopAppState): void {
    this.state = state;
    this.resolveBaseline();
    this.emit({ type: "stateChanged", state });
    this.schedulePrefetch();
  }

  private receivePatch(raw: DesktopStatePatch): void {
    if (this.fresh || !this.state) return;
    const patch = {
      ...raw,
      baseRevision: raw.baseRevision + this.revisionOffset,
      revision: raw.revision + this.revisionOffset,
    };
    if (this.statePull) {
      this.statePull.push(patch);
      return;
    }
    if (patch.revision <= this.state.revision) return;
    if (patch.baseRevision !== this.state.revision) {
      this.pullState(patch).catch(logFailure);
      return;
    }
    this.state = applyDesktopStatePatch(this.state, patch);
    this.emit({ type: "statePatch", patch });
    this.schedulePrefetch();
  }

  private async pullState(first: DesktopStatePatch): Promise<void> {
    this.statePull = [first];
    try {
      let next = this.rebased((await this.transport.invoke("getState", [])) as DesktopAppState);
      this.askForPatches();
      const held = this.state?.revision ?? 0;
      for (const patch of this.statePull)
        if (patch.baseRevision === next.revision) next = applyDesktopStatePatch(next, patch);
      this.statePull = null;
      if (next.revision >= held) this.takeState(next);
    } catch {
      // why: the next patch does not fit either, so it retries.
      this.statePull = null;
    }
  }

  private takeTranscript(record: SelectedTranscriptRecord | null): void {
    this.transcript = record;
    this.transcriptSynced = true;
    if (record) this.keep(record);
    this.emit({ type: "selectedTranscriptChanged", transcript: record });
  }

  private receiveDelta(delta: SessionTranscriptDelta): void {
    if (this.transcriptPull) {
      this.transcriptPull.again = true;
      return;
    }
    const inOrder =
      this.transcriptSequence === null || delta.sequence === this.transcriptSequence + 1;
    this.transcriptSequence = delta.sequence;
    const next = inOrder && this.transcriptSynced ? applyDelta(this.transcript, delta) : null;
    if (!next) {
      this.pullTranscript().catch(logFailure);
      return;
    }
    this.transcript = next;
    this.keep(next);
    this.emit({ type: "sessionTranscriptDelta", delta });
  }

  private async pullTranscript(): Promise<void> {
    const pull = { again: false };
    this.transcriptPull = pull;
    this.transcriptSynced = false;
    try {
      do {
        pull.again = false;
        const record = (await this.transport.invoke(
          "getSelectedTranscript",
          [],
        )) as SelectedTranscriptRecord | null;
        if (this.closed) return;
        this.takeTranscript(record);
      } while (pull.again);
      this.transcriptSequence = null;
    } catch {
      this.transcriptSynced = false;
    } finally {
      this.transcriptPull = null;
    }
  }

  private session(target: Target): SessionRecord | undefined {
    return this.state?.workspaces
      .find((workspace) => workspace.id === target.workspaceId)
      ?.sessions.find((session) => session.id === target.sessionId);
  }

  private keep(
    record: SelectedTranscriptRecord,
    stamp: string | undefined = this.session(record)?.updatedAt,
  ): void {
    const key = keyOf(record);
    this.transcripts.delete(key);
    this.transcripts.set(key, { record, stamp });
    if (this.transcripts.size > MAX_TRANSCRIPTS)
      this.transcripts.delete(this.transcripts.keys().next().value!);
  }

  private async fetchTranscript(target: Target): Promise<SelectedTranscriptRecord | null> {
    const stamp = this.session(target)?.updatedAt;
    const record = (await this.transport.invoke("getTranscript", [
      { workspaceId: target.workspaceId, sessionId: target.sessionId },
    ])) as SelectedTranscriptRecord | null;
    // why: while it loaded, the live stream may have opened this chat; the stream's copy is newer.
    const live = this.transcriptSynced ? this.transcript : null;
    if (live && keyOf(live) === keyOf(target)) return live;
    if (record) this.keep(record, stamp);
    return record;
  }

  private schedulePrefetch(): void {
    if (this.closed || this.prefetching || this.prefetchTimer) return;
    this.prefetchTimer = setTimeout(() => {
      this.prefetchTimer = undefined;
      this.prefetch().catch(logFailure);
    }, PREFETCH_DELAY_MS);
    this.prefetchTimer.unref?.();
  }

  private async prefetch(): Promise<void> {
    if (!this.state) return;
    this.prefetching = true;
    try {
      for (const target of likelyChats(this.state)) {
        if (this.closed) return;
        const kept = this.transcripts.get(keyOf(target));
        const session = this.session(target);
        if (
          !session ||
          (kept && (kept.stamp === session.updatedAt || session.status === "running"))
        )
          continue;
        await this.fetchTranscript(target);
        await new Promise((resolve) => setTimeout(resolve, PREFETCH_PAUSE_MS));
      }
    } catch {
      // why: preloading is only a head start; opening the chat still fetches it.
    } finally {
      this.prefetching = false;
    }
  }

  private emit(event: RemoteDesktopEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error("[remote-client] event listener failed", error);
      }
    }
  }
}

export function likelyChats(state: DesktopAppState, limit = PREFETCHED_CHATS): readonly Target[] {
  return state.workspaces
    .flatMap((workspace) =>
      workspace.sessions
        .filter((session) => !session.archivedAt)
        .map((session) => ({
          workspaceId: workspace.id,
          sessionId: session.id,
          first: session.pinnedAt || session.hasUnseenUpdate ? 1 : 0,
          usedAt: [session.updatedAt, session.lastViewedAt ?? ""].sort()[1]!,
        })),
    )
    .sort((a, b) => b.first - a.first || b.usedAt.localeCompare(a.usedAt))
    .slice(0, limit)
    .map(({ workspaceId, sessionId }) => ({ workspaceId, sessionId }));
}

function logFailure(error: unknown): void {
  console.error("[remote-client] local copy update failed", error);
}

function applyDelta(
  record: SelectedTranscriptRecord | null,
  delta: SessionTranscriptDelta,
): SelectedTranscriptRecord | null {
  const next = applyTranscriptDelta(record, delta);
  if (!next) return null;
  return new Set(next.transcript.map((item) => item.id)).size === next.transcript.length
    ? next
    : null;
}

function isState(value: unknown): value is DesktopAppState {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { workspaces?: unknown }).workspaces) &&
    typeof (value as { revision?: unknown }).revision === "number"
  );
}
