import type {
  SessionTranscriptAttachment,
  SessionTranscriptItem,
  SessionTranscriptThinking,
} from "@pi-gui/session-driver";

export const FILE_ATTACHMENT_BLOCK_START = "<pi-gui-file-attachments>";
export const FILE_ATTACHMENT_BLOCK_END = "</pi-gui-file-attachments>";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function messageText(message: Record<string, unknown>): string {
  if (message.role === "branchSummary" || message.role === "compactionSummary") {
    return typeof message.summary === "string" ? message.summary.trim() : "";
  }

  const { content } = message;
  if (typeof content === "string") {
    return stripSerializedFileAttachments(content, message.role).text.trim();
  }

  if (Array.isArray(content)) {
    return content
      .map((part) =>
        isRecord(part) && part.type === "text" && typeof part.text === "string"
          ? stripSerializedFileAttachments(part.text, message.role).text
          : "",
      )
      .filter((text) => text.length > 0)
      .join("\n\n")
      .trim();
  }

  return "";
}

export function messageAttachments(message: Record<string, unknown>) {
  const { content } = message;
  if (typeof content === "string") {
    return stripSerializedFileAttachments(content, message.role).attachments;
  }

  if (!Array.isArray(content)) {
    return [];
  }

  return content.flatMap((part) => {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
      return stripSerializedFileAttachments(part.text, message.role).attachments;
    }

    if (
      !isRecord(part) ||
      part.type !== "image" ||
      typeof part.data !== "string" ||
      typeof part.mimeType !== "string"
    ) {
      return [];
    }

    return [
      {
        kind: "image" as const,
        data: part.data,
        mimeType: part.mimeType,
        ...(typeof part.name === "string" ? { name: part.name } : {}),
      },
    ];
  });
}

export function assistantItems(
  message: Record<string, unknown>,
  id: string,
  createdAt: string,
): SessionTranscriptItem[] {
  const thinking = new Map(thinkingItems(message, id, createdAt).map((item) => [item.id, item]));
  const parts: readonly unknown[] = Array.isArray(message.content) ? message.content : [];
  const items: SessionTranscriptItem[] = [];
  let start = 0;
  const addText = (content: unknown) => {
    const segment = { ...message, content };
    const text = messageText(segment);
    const attachments = messageAttachments(segment);
    if (!text && attachments.length === 0) return;
    items.push({
      kind: "message",
      id: `${id}:text:${start}`,
      role: "assistant",
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      createdAt,
    });
  };
  parts.forEach((_, index) => {
    const thought = thinking.get(`${id}:thinking:${index}`);
    if (!thought) return;
    addText(parts.slice(start, index));
    const previous = items.at(-1);
    if (previous?.kind === "thinking") {
      items[items.length - 1] = {
        ...thought,
        id: previous.id,
        text: `${previous.text}\n\n${thought.text}`,
      };
    } else {
      items.push(thought);
    }
    start = index + 1;
  });
  addText(Array.isArray(message.content) ? parts.slice(start) : message.content);
  const last = items.map((item) => item.kind).lastIndexOf("message");
  return items.map((item, index) =>
    index === last && item.kind === "message"
      ? { ...item, id, ...(typeof message.id === "string" ? { sourceMessageId: id } : {}) }
      : item,
  );
}

// why: only the last thought gets a duration, and only without reply text, since streaming an answer is not thinking.
function thinkingItems(
  message: Record<string, unknown>,
  id: string,
  createdAt: string,
): SessionTranscriptThinking[] {
  const { content } = message;
  if (!Array.isArray(content)) return [];
  const items = content.flatMap((part, partIndex) => {
    if (!isRecord(part) || part.type !== "thinking" || typeof part.thinking !== "string") return [];
    const text = part.thinking.trim();
    return text
      ? [{ kind: "thinking" as const, id: `${id}:thinking:${partIndex}`, createdAt, text }]
      : [];
  });
  const last = items.at(-1);
  const durationMs =
    typeof message.savedAt === "string" ? Date.parse(message.savedAt) - Date.parse(createdAt) : NaN;
  const wroteText = content.some(
    (part) =>
      isRecord(part) && part.type === "text" && typeof part.text === "string" && part.text.trim(),
  );
  if (!last || wroteText || !(durationMs >= 0)) return items;
  return [...items.slice(0, -1), { ...last, durationMs }];
}

function stripSerializedFileAttachments(
  text: string,
  role: unknown,
): { readonly text: string; readonly attachments: readonly SessionTranscriptAttachment[] } {
  if (role !== "user" || !text.startsWith(FILE_ATTACHMENT_BLOCK_START)) {
    return {
      text,
      attachments: [],
    };
  }

  const endIndex = text.indexOf(FILE_ATTACHMENT_BLOCK_END, FILE_ATTACHMENT_BLOCK_START.length);
  if (endIndex < 0) {
    return {
      text,
      attachments: [],
    };
  }

  const payload = text.slice(FILE_ATTACHMENT_BLOCK_START.length, endIndex);
  const remainder = text.slice(endIndex + FILE_ATTACHMENT_BLOCK_END.length).replace(/^\n+/, "");
  const attachments = parseSerializedFileAttachments(payload);
  if (attachments.length === 0) {
    return {
      text,
      attachments: [],
    };
  }

  return {
    text: remainder,
    attachments,
  };
}

function parseSerializedFileAttachments(payload: string): SessionTranscriptAttachment[] {
  try {
    const parsed = JSON.parse(payload) as {
      readonly version?: unknown;
      readonly files?: readonly unknown[];
    };
    if (parsed.version !== 1 || !Array.isArray(parsed.files)) {
      return [];
    }

    return parsed.files.flatMap((entry) => {
      if (
        !isRecord(entry) ||
        entry.kind !== "file" ||
        typeof entry.name !== "string" ||
        typeof entry.mimeType !== "string" ||
        typeof entry.fsPath !== "string"
      ) {
        return [];
      }

      return [
        {
          kind: "file" as const,
          name: entry.name,
          mimeType: entry.mimeType,
          fsPath: entry.fsPath,
          ...(typeof entry.sizeBytes === "number" ? { sizeBytes: entry.sizeBytes } : {}),
        },
      ];
    });
  } catch {
    return [];
  }
}
