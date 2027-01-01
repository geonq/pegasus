import { hostname } from "node:os";
import { SessionLeasedError } from "@pi-gui/pi-sdk-driver";

export function describeStoreError(error: unknown): string {
  if (isSessionLeasedError(error)) {
    const { holder } = error;
    const where = holder.surface === "pi-cli" ? "the pi CLI" : "another pi instance";
    // why: a lease held on another machine may outlive a crash there for a few minutes.
    const next =
      holder.hostname === hostname() ? "Close it there" : "Close it there or wait a few minutes";
    return `This session is currently open in ${where} (pid ${holder.pid} on host ${holder.hostname}). ${next} to continue here.`;
  }
  return error instanceof Error ? error.message : String(error);
}

function isSessionLeasedError(error: unknown): error is SessionLeasedError {
  return (
    error instanceof SessionLeasedError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "SESSION_LEASED")
  );
}
