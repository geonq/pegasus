import { sessionKey } from "@pi-gui/session-driver";
import type { CancelRunOutcome, SessionRef } from "@pi-gui/session-driver";
import type { DesktopAppState } from "../../contracts/desktop-state";
import type { SessionStateMap } from "./session-state-map";

interface RunStopHost {
  readonly driver: {
    cancelCurrentRun(sessionRef: SessionRef): Promise<CancelRunOutcome>;
  };
  readonly conversationState: Pick<SessionStateMap, "sessionErrorsBySession">;
  initialize(): Promise<void>;
  emit(): DesktopAppState;
  withSessionError(sessionRef: SessionRef, error: unknown): Promise<DesktopAppState>;
  clearConversationError(): void;
  schedulePersistUiState(): void;
}

export async function cancelCurrentRun(
  store: RunStopHost,
  sessionRef: SessionRef | undefined,
): Promise<DesktopAppState> {
  await store.initialize();
  if (!sessionRef) {
    return store.emit();
  }

  try {
    await stopRun(store, sessionRef);
    return store.emit();
  } catch (error) {
    return store.withSessionError(sessionRef, error);
  }
}

export async function stopRunForCaller(
  store: RunStopHost,
  sessionRef: SessionRef,
): Promise<CancelRunOutcome> {
  await store.initialize();
  const outcome = await stopRun(store, sessionRef);
  store.emit();
  return outcome;
}

async function stopRun(store: RunStopHost, sessionRef: SessionRef): Promise<CancelRunOutcome> {
  const outcome = await store.driver.cancelCurrentRun(sessionRef);
  // why: the queued message-end event owns this clear, so a delayed host event queue
  // can still associate the partial live row with its persisted Pi entry.
  store.conversationState.sessionErrorsBySession.delete(sessionKey(sessionRef));
  store.clearConversationError();
  store.schedulePersistUiState();
  return outcome;
}
