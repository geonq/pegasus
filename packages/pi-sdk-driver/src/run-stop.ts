import type { CancelRunOutcome, SessionRef } from "@pi-gui/session-driver";
import { sessionKey } from "@pi-gui/session-driver";

interface AbortableSession {
  abort(): Promise<void>;
}

export class RunStop {
  private abortError: string | undefined;
  private pendingAbort: Promise<void> | undefined;

  constructor(session: AbortableSession, sessionRef: SessionRef, starting: boolean) {
    try {
      const aborted = session.abort();
      // why: SDK abort waits for idle, which can be blocked by a pending startup hook.
      // Stop must still return promptly; agent_start applies the deferred abort.
      if (starting) {
        aborted.catch((error: unknown) => {
          console.warn(
            `[pi-sdk-driver] startup abort failed for ${sessionKey(sessionRef)}:`,
            error,
          );
        });
      } else {
        this.pendingAbort = aborted;
      }
    } catch (error) {
      this.recordFailure(sessionRef, error);
    }
  }

  get pending(): Promise<void> | undefined {
    return this.pendingAbort;
  }

  recordFailure(sessionRef: SessionRef, error: unknown): void {
    // why: Abort is best-effort. Even if the runtime reports a failure we still
    // reset local run state below so the UI does not stay stuck on "running".
    console.warn(`[pi-sdk-driver] abort failed for ${sessionKey(sessionRef)}:`, error);
    this.abortError = error instanceof Error ? error.message : String(error);
  }

  outcome(starting: boolean, abortOnRunStart: boolean, streaming: boolean): CancelRunOutcome {
    if (this.abortError !== undefined) {
      return { stopped: false, error: this.abortError };
    }
    if (starting && (abortOnRunStart || streaming)) {
      return { stopped: false, pending: true };
    }
    return { stopped: true };
  }
}
