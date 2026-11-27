import type { DesktopAppState, SelectedTranscript } from "./types.ts";

/**
 * What the phone keeps on disk between launches: the last state (home list) and the transcripts of
 * the last opened chats, so a cold start draws at once, marked stale until the PC answers.
 * Versioned: a file from another version, another PC, or one that does not parse is dropped.
 */
export const SNAPSHOT_VERSION = 1;
/** Rows kept per chat; the newest ones, which is what a reopened chat shows first. */
export const SNAPSHOT_ROWS_PER_CHAT = 300;

export interface Snapshot {
  readonly state: DesktopAppState | null;
  readonly transcripts: readonly SelectedTranscript[];
}

export function encodeSnapshot(hostUrl: string, snapshot: Snapshot): string {
  return JSON.stringify({
    version: SNAPSHOT_VERSION,
    hostUrl,
    state: snapshot.state,
    // shortcut: older rows are cut, so a long chat reopened offline shows its last 300 rows; the PC
    // sends the whole transcript once it answers.
    transcripts: snapshot.transcripts.map((t) => ({
      workspaceId: t.workspaceId,
      sessionId: t.sessionId,
      transcript: t.transcript.slice(-SNAPSHOT_ROWS_PER_CHAT),
    })),
  });
}

/** The saved snapshot, or null when there is none for this PC or it cannot be read. */
export function decodeSnapshot(hostUrl: string, text: string | null): Snapshot | null {
  if (!text) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const file = raw as {
    version?: unknown;
    hostUrl?: unknown;
    state?: unknown;
    transcripts?: unknown;
  };
  if (file.version !== SNAPSHOT_VERSION || file.hostUrl !== hostUrl) return null;
  const state = isState(file.state) ? file.state : null;
  const transcripts = Array.isArray(file.transcripts) ? file.transcripts.filter(isTranscript) : [];
  return { state, transcripts };
}

function isState(value: unknown): value is DesktopAppState {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { workspaces?: unknown }).workspaces) &&
    typeof (value as { revision?: unknown }).revision === "number"
  );
}

function isTranscript(value: unknown): value is SelectedTranscript {
  if (typeof value !== "object" || value === null) return false;
  const t = value as { workspaceId?: unknown; sessionId?: unknown; transcript?: unknown };
  return (
    typeof t.workspaceId === "string" &&
    typeof t.sessionId === "string" &&
    Array.isArray(t.transcript)
  );
}
