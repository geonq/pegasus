// What happened to the dialogs this chat asked, after they left the PC's pending list. Pure.
// Orca keeps a receipt in the transcript (NativeChatResolutionReceipt); the PC sends none yet,
// so the phone remembers what it answered for as long as the chat is open.
import type { PendingDialog, PendingDialogAnswer } from "../../api/types.ts";

export interface Receipt {
  readonly requestId: string;
  readonly title: string;
  /** "Allowed", "Declined", "Not now", "Answered: …", or "Answered on the PC". */
  readonly outcome: string;
  readonly tone: "success" | "danger" | "neutral";
  /** The agent a child dialog came from. */
  readonly from?: string;
}

export function outcomeOf(
  dialog: PendingDialog,
  answer: PendingDialogAnswer | undefined,
): Pick<Receipt, "outcome" | "tone"> {
  if (!answer) return { outcome: "Answered elsewhere", tone: "neutral" };
  if ("cancelled" in answer) return { outcome: "Not now", tone: "neutral" };
  if ("confirmed" in answer) {
    return answer.confirmed
      ? { outcome: "Allowed", tone: "success" }
      : { outcome: "Declined", tone: "danger" };
  }
  const value = answer.value.trim();
  if (dialog.kind === "select") return { outcome: `Chose ${value}`, tone: "success" };
  const short = value.length > 60 ? `${value.slice(0, 59)}…` : value;
  return { outcome: short ? `Answered "${short}"` : "Answered", tone: "success" };
}

/**
 * Dialogs seen pending before that are gone now become receipts, newest last. `answers` holds
 * what this phone sent, by request id; a dialog that left without one was answered elsewhere.
 */
export function settle(
  seen: ReadonlyMap<string, { readonly dialog: PendingDialog; readonly from?: string }>,
  pendingIds: ReadonlySet<string>,
  answers: ReadonlyMap<string, PendingDialogAnswer>,
): Receipt[] {
  const receipts: Receipt[] = [];
  for (const [requestId, { dialog, from }] of seen) {
    if (pendingIds.has(requestId)) continue;
    receipts.push({
      requestId,
      title: dialog.title,
      ...outcomeOf(dialog, answers.get(requestId)),
      ...(from ? { from } : {}),
    });
  }
  return receipts;
}
