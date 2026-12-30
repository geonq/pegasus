import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ForkSessionOptions } from "@pi-gui/session-driver";
import { isRecord, messageText } from "./message-content.js";
import { transcriptFromMessages } from "./session-supervisor-utils.js";

export type SessionBranchEntry = ReturnType<SessionManager["getBranch"]>[number];
export type SessionMessageBranchEntry = Extract<SessionBranchEntry, { type: "message" }>;

interface RenderedRow {
  readonly role: string;
  readonly fullText: string;
  readonly continuesReply: boolean;
}

export function resolveForkSourceEntry(
  branch: readonly SessionBranchEntry[],
  renderedMessages: readonly unknown[],
  options: ForkSessionOptions,
): SessionMessageBranchEntry | undefined {
  const messageEntries = branch.filter(
    (entry): entry is SessionMessageBranchEntry => entry.type === "message",
  );
  if (options.sourceMessageId) {
    return messageEntries.find((entry) => entry.id === options.sourceMessageId);
  }

  const rows = renderedMessages.flatMap(renderedRows);
  if (options.sourceMessageIndex !== undefined) {
    return findEntryForRow(messageEntries, rows, options.sourceMessageIndex);
  }
  if (options.userMessageIndex === undefined) return undefined;

  let userMessageIndex = -1;
  const rowIndex = rows.findIndex(
    (row) => row.role === "user" && ++userMessageIndex === options.userMessageIndex,
  );
  return findEntryForRow(messageEntries, rows, rowIndex);
}

function renderedRows(message: unknown): RenderedRow[] {
  if (!isRecord(message)) return [];
  const fullText = messageText(message);
  return transcriptFromMessages([message])
    .flatMap((item) => (item.kind === "message" ? [item.role] : []))
    .map((role, index) => ({ role, fullText, continuesReply: index > 0 }));
}

function findEntryForRow(
  entries: readonly SessionMessageBranchEntry[],
  rows: readonly RenderedRow[],
  targetIndex: number,
): SessionMessageBranchEntry | undefined {
  const target = rows[targetIndex];
  if (!target || (target.role !== "user" && target.role !== "assistant")) return undefined;
  let entryIndex = -1;
  for (const row of rows.slice(0, targetIndex + 1)) {
    if (row.continuesReply || (row.role !== "user" && row.role !== "assistant")) continue;
    const previousIndex = entryIndex;
    entryIndex = entries.findIndex(
      (entry, index) =>
        index > previousIndex &&
        entry.message.role === row.role &&
        messageText(entry.message as unknown as Record<string, unknown>) === row.fullText,
    );
    if (entryIndex === -1) return undefined;
  }
  return entries[entryIndex];
}
