import type { QueuedComposerMessage } from "../../api/types.ts";
import { attachmentProblem, type ImageAttachment } from "./wire.ts";

export type QueuedDraftResult =
  | { readonly ok: true; readonly text: string; readonly images: readonly ImageAttachment[] }
  | { readonly ok: false; readonly error: string };

export function appendQueuedDraft(
  draft: string,
  images: readonly ImageAttachment[],
  queued: QueuedComposerMessage,
): QueuedDraftResult {
  const attachments = queued.attachments ?? [];
  const queuedImages: ImageAttachment[] = [];
  for (const attachment of attachments) {
    if (attachment.kind !== "image") {
      return { ok: false, error: "Messages with files can't be edited on this phone." };
    }
    const problem = attachmentProblem([...images, ...queuedImages], attachment);
    if (problem) return { ok: false, error: problem };
    queuedImages.push(attachment);
  }

  const text = !draft
    ? queued.text
    : !queued.text
      ? draft
      : `${draft}${draft.endsWith("\n") ? "" : "\n"}${queued.text}`;
  return { ok: true, text, images: [...images, ...queuedImages] };
}
