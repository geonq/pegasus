import type { SessionRef } from "@pi-gui/session-driver";

// A report goes to the chat that last messaged the child, not always the one that created it:
// resuming an old chat's child from a new chat woke the old, huge chat with every report and
// burned the owner's session (2026-12-16). Kept in memory: after a restart reports go to the creator.
const lastSenderByChild = new Map<string, SessionRef>();
const skippedReports = new Set<string>();

/** A child stopped by the app itself (an update restart) is not finished; its parent hears nothing. */
export function skipNextChildReport(childSessionId: string): void {
  skippedReports.add(childSessionId);
}

export function takeSkippedReport(childSessionId: string): boolean {
  return skippedReports.delete(childSessionId);
}

export function recordChildSender(childSessionId: string, sender: SessionRef): void {
  lastSenderByChild.set(childSessionId, sender);
}

export function reportRecipient(
  child: {
    readonly childSessionId: string;
    readonly parentWorkspaceId: string;
    readonly parentSessionId: string;
  },
  exists: (ref: SessionRef) => boolean,
): SessionRef {
  const sender = lastSenderByChild.get(child.childSessionId);
  return sender && exists(sender)
    ? sender
    : { workspaceId: child.parentWorkspaceId, sessionId: child.parentSessionId };
}
