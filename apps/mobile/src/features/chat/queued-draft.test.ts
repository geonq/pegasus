// node --test --experimental-strip-types src/features/chat/queued-draft.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueuedComposerMessage } from "../../api/types.ts";
import { appendQueuedDraft } from "./queued-draft.ts";
import type { ImageAttachment } from "./wire.ts";

const image = (id: string): ImageAttachment => ({
  id,
  kind: "image",
  name: `${id}.jpg`,
  mimeType: "image/jpeg",
  data: "YQ==",
});

const queued = (
  text: string,
  attachments: NonNullable<QueuedComposerMessage["attachments"]>,
): QueuedComposerMessage => ({
  id: "queued",
  mode: "followUp",
  text,
  attachments,
  createdAt: "2026-11-25T10:00:00.000Z",
});

test("editing a queued message appends to the draft and restores its photos", () => {
  const current = image("current");
  const photo = image("queued");
  assert.deepEqual(appendQueuedDraft("I'm typing", [current], queued("also this", [photo])), {
    ok: true,
    text: "I'm typing\nalso this",
    images: [current, photo],
  });
});

test("editing a photo-only queued message restores the photo without inventing text", () => {
  const photo = image("queued");
  assert.deepEqual(appendQueuedDraft("", [], queued("", [photo])), {
    ok: true,
    text: "",
    images: [photo],
  });
});

test("queued edit leaves over-limit or PC-file messages in the queue", () => {
  const full = [image("1"), image("2"), image("3"), image("4")];
  assert.deepEqual(appendQueuedDraft("draft", full, queued("queued", [image("5")])), {
    ok: false,
    error: "At most 4 photos per message.",
  });
  assert.deepEqual(
    appendQueuedDraft(
      "draft",
      [],
      queued("queued", [
        {
          id: "file",
          kind: "file",
          name: "notes.txt",
          mimeType: "text/plain",
          fsPath: "C:/notes.txt",
        },
      ]),
    ),
    { ok: false, error: "Messages with files can't be edited on this phone." },
  );
});
