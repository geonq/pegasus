import type { OrchestrationChildTranscriptMessage } from "../../contracts/desktop-state";
import type { OrchestrationThreadListEntry } from "./orchestration-runtime";

// Token budget: one read_thread of a long chat cost a third of the owner's session (2026-12-16).
// Older messages page through memory_zoom, so read_thread shows only the recent tail.
export const MAX_READ_THREAD_MESSAGES = 12;
const MAX_READ_THREAD_MESSAGE_CHARS = 1500;
const MAX_LISTED_WORKSPACE_THREADS = 12;
const MAX_THREAD_PREVIEW_CHARS = 160;

export function formatThreadList(threads: readonly OrchestrationThreadListEntry[]): string {
  if (threads.length === 0) {
    return "No visible threads.";
  }
  // Sorted current, children, then workspace by recency: only the workspace tail is cut.
  const workspace = threads.filter((thread) => thread.relationship === "workspace");
  const hidden = Math.max(0, workspace.length - MAX_LISTED_WORKSPACE_THREADS);
  const shown = hidden ? threads.slice(0, threads.length - hidden) : threads;
  return [
    "Visible threads:",
    ...shown.map(
      (thread) =>
        `- ${thread.threadId} (${thread.relationship}, ${thread.status}): ${thread.title}` +
        (thread.supervisionGate
          ? ` [gate=${thread.supervisionGate}: ${thread.supervisionReason ?? "monitoring"}]`
          : "") +
        (thread.preview
          ? ` - ${clipText(thread.preview.replace(/\s+/g, " "), MAX_THREAD_PREVIEW_CHARS)}`
          : ""),
    ),
    ...(hidden
      ? [
          `(${hidden} older workspace threads not listed; read_thread and memory_index still find them by id.)`,
        ]
      : []),
  ].join("\n");
}

export function formatThreadReadResult(result: {
  readonly threadId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly status: string;
  readonly goal?: string;
  readonly messages: readonly OrchestrationChildTranscriptMessage[];
}): string {
  const lines = [
    `Thread ${result.threadId}: ${result.title}`,
    `Status: ${result.status}`,
    ...(result.goal ? [`Goal: ${result.goal}`] : []),
    "Transcript:",
  ];
  if (result.messages.length === 0) {
    lines.push("- No transcript messages loaded.");
  } else {
    lines.push(
      ...result.messages.map(
        (message) => `- ${message.role}: ${clipText(message.text, MAX_READ_THREAD_MESSAGE_CHARS)}`,
      ),
    );
  }
  if (result.messages.length >= MAX_READ_THREAD_MESSAGES) {
    lines.push(
      `(Last ${MAX_READ_THREAD_MESSAGES} messages only. Older ones: memory_zoom chat:${result.sessionId} with from/limit.)`,
    );
  }
  return lines.join("\n");
}

function clipText(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}… (clipped)` : trimmed;
}
