import type { SessionMessageInput } from "@pi-gui/session-driver";
import type { SessionQueuedMessage } from "@pi-gui/session-driver/types";

export function queuedMessageFromInput(
  input: SessionMessageInput,
  timestamp: string,
): SessionQueuedMessage {
  return {
    id: crypto.randomUUID(),
    mode: input.deliverAs!,
    text: input.text,
    ...(input.attachments
      ? {
          attachments: input.attachments.map((attachment) => ({ ...attachment })),
        }
      : {}),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}
