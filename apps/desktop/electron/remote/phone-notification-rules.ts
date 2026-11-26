import type { SessionDriverEvent, SessionRef } from "@pi-gui/session-driver";
import type { DesktopAppState } from "../../contracts/desktop-state";

/** One alert for the owner's phone, before it is sent to ntfy. */
export interface PhoneNotification {
  readonly title: string;
  readonly body: string;
  readonly tags: readonly string[];
  readonly priority: "high" | "default";
  /** `pegasus://chat?workspace=…&session=…`: tapping the alert opens that chat in the phone app. */
  readonly click: string;
  /** Once per run or dialog: session plus run id or dialog id. */
  readonly dedupeKey: string;
}

export interface PhoneNotificationContext {
  /** The desktop window is focused and shows this chat. */
  readonly isViewed: (ref: SessionRef) => boolean;
}

const SUMMARY_LIMIT = 100;

export function chatLink(ref: SessionRef): string {
  return `pegasus://chat?workspace=${encodeURIComponent(ref.workspaceId)}&session=${encodeURIComponent(ref.sessionId)}`;
}

/**
 * The chat a subagent belongs to, by the rule the phone and the desktop sidebar use to hide
 * subagent chats (home list `buildHome`, `thread-groups.ts`): both chats are listed and differ.
 */
function parentOf(state: DesktopAppState, ref: SessionRef): SessionRef | undefined {
  const listed = new Set(
    state.workspaces.flatMap((workspace) =>
      workspace.sessions.map((session) => `${workspace.id}:${session.id}`),
    ),
  );
  const childKey = `${ref.workspaceId}:${ref.sessionId}`;
  for (const child of state.orchestrationChildren ?? []) {
    const parentKey = `${child.parentWorkspaceId}:${child.parentSessionId}`;
    if (
      `${child.childWorkspaceId}:${child.childSessionId}` === childKey &&
      parentKey !== childKey &&
      listed.has(childKey) &&
      listed.has(parentKey)
    ) {
      return { workspaceId: child.parentWorkspaceId, sessionId: child.parentSessionId };
    }
  }
  return undefined;
}

/** One short line of plain text: markdown marks, paths and long secret-looking tokens removed. */
export function plainLine(text: string | undefined, fallback = ""): string {
  const line = (text ?? "")
    .replace(/```[\s\S]*?```/gu, " ")
    .split(/\r?\n/u)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  const cleaned = (line ?? "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/[`*_~>#]+/gu, "")
    .split(/\s+/u)
    .map((word) =>
      /[\\/]/u.test(word) || /^[A-Za-z0-9_-]{24,}$/u.test(word) || /^sk-/u.test(word) ? "…" : word,
    )
    .join(" ")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > SUMMARY_LIMIT ? `${cleaned.slice(0, SUMMARY_LIMIT - 1)}…` : cleaned;
}

function titleOf(state: DesktopAppState, ref: SessionRef): { title: string; archived: boolean } {
  const session = state.workspaces
    .find((workspace) => workspace.id === ref.workspaceId)
    ?.sessions.find((entry) => entry.id === ref.sessionId);
  return {
    title: plainLine(session?.title, "Pegasus chat"),
    archived: Boolean(session?.archivedAt),
  };
}

/**
 * What one session event means for the phone. Main chats only: a subagent never notifies on its
 * own run, and its question or approval is announced on the chat that started it, as the phone
 * shows it there. A run the owner stopped raises no run event, so it never notifies.
 */
export function decidePhoneNotifications(
  event: SessionDriverEvent,
  state: DesktopAppState,
  context: PhoneNotificationContext,
): readonly PhoneNotification[] {
  if (event.type === "hostUiRequest") {
    const request = event.request;
    if (
      request.kind !== "confirm" &&
      request.kind !== "input" &&
      request.kind !== "select" &&
      request.kind !== "editor"
    ) {
      return [];
    }
    const chat = parentOf(state, event.sessionRef) ?? event.sessionRef;
    const { title, archived } = titleOf(state, chat);
    if (archived || context.isViewed(chat)) return [];
    const summary = plainLine(request.title, "A question is waiting");
    return [
      {
        title,
        body: `Needs your decision: ${summary}`,
        tags: ["bell"],
        priority: "high",
        click: chatLink(chat),
        dedupeKey: `dialog:${event.sessionRef.workspaceId}:${event.sessionRef.sessionId}:${request.requestId}`,
      },
    ];
  }
  if (event.type !== "runCompleted" && event.type !== "runFailed") return [];
  if (parentOf(state, event.sessionRef)) return [];
  const { title, archived } = titleOf(state, event.sessionRef);
  if (archived || context.isViewed(event.sessionRef)) return [];
  const runPart = event.runId ?? event.timestamp;
  const dedupeKey = `run:${event.sessionRef.workspaceId}:${event.sessionRef.sessionId}:${runPart}`;
  if (event.type === "runFailed") {
    const reason = plainLine(event.error.message);
    return [
      {
        title,
        body: reason ? `Failed\n${reason}` : "Failed",
        tags: ["x"],
        priority: "default",
        click: chatLink(event.sessionRef),
        dedupeKey,
      },
    ];
  }
  const session = state.workspaces
    .find((workspace) => workspace.id === event.sessionRef.workspaceId)
    ?.sessions.find((entry) => entry.id === event.sessionRef.sessionId);
  const last = plainLine(session?.preview);
  return [
    {
      title,
      body: last ? `Done\n${last}` : "Done",
      tags: ["white_check_mark"],
      priority: "default",
      click: chatLink(event.sessionRef),
      dedupeKey,
    },
  ];
}
