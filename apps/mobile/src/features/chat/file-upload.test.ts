import assert from "node:assert/strict";
import test from "node:test";
import {
  FILE_MAX_BYTES,
  FILES_MAX_COUNT,
  fileProblem,
  formatBytes,
  parseUploadReply,
  progressLabel,
  readyFiles,
  uploadProgress,
  uploadRequest,
  uploading,
  type FileChip,
} from "./file-upload.ts";

const ready = (id: string): FileChip => ({
  id,
  state: "ready",
  attachment: {
    id,
    kind: "file",
    name: `${id}.pdf`,
    mimeType: "application/pdf",
    fsPath: `D:\\up\\${id}.pdf`,
    sizeBytes: 3,
  },
});

test("a picked file is refused when empty, over 100 MB or past the count; failed chips do not count", () => {
  assert.equal(fileProblem([], { name: "a.zip", size: 10 }), null);
  assert.equal(fileProblem([], { name: "a.zip" }), null);
  assert.match(fileProblem([], { name: "a.zip", size: 0 }) ?? "", /empty/);
  assert.match(fileProblem([], { name: "v.mov", size: FILE_MAX_BYTES + 1 }) ?? "", /100 MB/);
  const full = Array.from({ length: FILES_MAX_COUNT }, (_, i) => ready(`f${i}`));
  assert.match(fileProblem(full, { name: "x", size: 1 }) ?? "", /At most 8/);
  const failed: FileChip = { id: "x", state: "failed", name: "x", error: "no" };
  assert.equal(fileProblem([...full.slice(1), failed], { name: "x", size: 1 }), null);
});

test("only uploaded files are sent, and an upload in flight holds the send", () => {
  const busy: FileChip = { id: "u", state: "uploading", name: "u", sent: 1, total: 4 };
  assert.deepEqual(
    readyFiles([ready("a"), busy]).map((file) => file.id),
    ["a"],
  );
  assert.equal(uploading([ready("a"), busy]), true);
  assert.equal(uploading([ready("a")]), false);
  assert.equal(progressLabel(1, 4), "25%");
  assert.equal(progressLabel(9, 4), "100%");
  assert.equal(progressLabel(0, -1), "Uploading…");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2 KB");
  assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MB");
});

test("progress counts the iPhone sends as BigInt become a percentage", () => {
  const { sent, total } = uploadProgress({ bytesSent: 750_000n, totalBytes: 3_000_000n });
  assert.equal(progressLabel(sent, total), "25%");
});

test("the upload names its chat and file in encoded headers behind the bearer token", () => {
  const request = uploadRequest(
    { url: "http://100.64.0.1:7000", token: "t".repeat(40), hostName: "PC" },
    { workspaceId: "D:\\Pi\\Alpha", sessionId: "s1" },
    "Résumé 1.pdf",
  );
  assert.equal(request.url, "http://100.64.0.1:7000/v1/phone/upload");
  assert.equal(request.headers.Authorization, `Bearer ${"t".repeat(40)}`);
  assert.equal(request.headers["X-Pegasus-Workspace"], "D%3A%5CPi%5CAlpha");
  assert.equal(request.headers["X-Pegasus-Name"], "R%C3%A9sum%C3%A9%201.pdf");
  assert.ok(Object.values(request.headers).every((value) => /^[\x20-\x7e]+$/u.test(value)));
});

test("the PC's reply becomes a file attachment, or a message the person can act on", () => {
  const ok = parseUploadReply(
    200,
    JSON.stringify({
      version: 1,
      result: { fsPath: "D:\\up\\a.pdf", name: "a.pdf", sizeBytes: 3 },
    }),
    "id1",
    "application/pdf",
    "PC",
  );
  assert.deepEqual(ok, {
    attachment: {
      id: "id1",
      kind: "file",
      name: "a.pdf",
      mimeType: "application/pdf",
      fsPath: "D:\\up\\a.pdf",
      sizeBytes: 3,
    },
  });
  const tooBig = JSON.stringify({
    version: 1,
    error: { code: "file_too_large", message: "The file is larger than 100 MB." },
  });
  assert.deepEqual(parseUploadReply(413, tooBig, "i", "x", "PC"), {
    error: "The file is larger than 100 MB.",
  });
  assert.match(
    (parseUploadReply(404, "", "i", "x", "PC") as { error: string }).error,
    /newer Pegasus/,
  );
  assert.match(
    (parseUploadReply(401, "", "i", "x", "PC") as { error: string }).error,
    /Pair it again/,
  );
  assert.match(
    (parseUploadReply(502, "<html>", "i", "x", "PC") as { error: string }).error,
    /HTTP 502/,
  );
  assert.ok("error" in parseUploadReply(200, "{}", "i", "x", "PC"));
});
