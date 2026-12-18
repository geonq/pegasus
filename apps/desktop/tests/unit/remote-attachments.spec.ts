import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  assertPhoneUploads,
  chatUploadsDir,
  phoneUploadsRoot,
  PHONE_UPLOAD_MAX_BYTES,
} from "../../electron/remote/remote-attachments";
import { validateRemoteDesktopInvocation } from "../../electron/remote/remote-desktop-policy";

const scope = new Set(["w1"]);
const file = (fsPath: string) => ({
  id: "f1",
  kind: "file" as const,
  name: "report.pdf",
  mimeType: "application/pdf",
  fsPath,
});

let root: string;
let chat: string;
test.beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "phone-uploads-"));
  chat = chatUploadsDir(root, "w1", "s1");
  mkdirSync(join(chat, "a1"), { recursive: true });
  writeFileSync(join(chat, "a1", "report.pdf"), "pdf");
});
test.afterEach(() => rmSync(root, { recursive: true, force: true }));

test("the uploads folder sits next to the agent folder and matches the host's chat folder", () => {
  expect(phoneUploadsRoot(join("D:", ".state", "agent"))).toBe(
    join("D:", ".state", "phone-uploads"),
  );
  expect(chatUploadsDir("R", "w1", "s1")).toBe(join("R", "0ad1c48e6e21887a17cbe05484b50b5a"));
});

test("sendText takes a phone file with an absolute path; startThread still takes images only", () => {
  const sent = validateRemoteDesktopInvocation(
    "sendText",
    ["read this", { attachments: [{ ...file(join(chat, "a1", "report.pdf")), extra: 1 }] }],
    scope,
  );
  expect(sent).toEqual({
    method: "sendText",
    args: ["read this", { attachments: [file(join(chat, "a1", "report.pdf"))] }],
  });
  expect(() =>
    validateRemoteDesktopInvocation(
      "sendText",
      ["x", { attachments: [file("a1/report.pdf")] }],
      scope,
    ),
  ).toThrow("File path is invalid");
  expect(() =>
    validateRemoteDesktopInvocation(
      "startThread",
      [{ rootWorkspaceId: "w1", environment: "local", attachments: [file(join(chat, "x"))] }],
      scope,
    ),
  ).toThrow("Only images can be sent from a remote client");
});

test("a file uploaded into this chat's folder is accepted", async () => {
  await expect(
    assertPhoneUploads([file(join(chat, "a1", "report.pdf"))], chat),
  ).resolves.toBeUndefined();
  await expect(assertPhoneUploads([], undefined)).resolves.toBeUndefined();
});

test("paths outside the chat's folder, traversal, folders and missing files are refused", async () => {
  const outside = join(root, "secret.txt");
  writeFileSync(outside, "secret");
  const other = chatUploadsDir(root, "w1", "s2");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "theirs.txt"), "x");
  for (const fsPath of [
    outside,
    join(other, "theirs.txt"),
    join(chat, "a1", "..", "..", "secret.txt"),
    `${chat}${"/"}..${"/"}secret.txt`,
    chat,
    join(chat, "a1"),
    join(chat, "a1", "missing.pdf"),
    "C:\\Windows\\win.ini",
  ]) {
    await expect(assertPhoneUploads([file(fsPath)], chat), fsPath).rejects.toThrow(
      "Only files uploaded from this phone to this chat",
    );
  }
});

test("a link inside the folder that points outside it is refused", async () => {
  const outside = join(root, "elsewhere");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "secret");
  symlinkSync(outside, join(chat, "a1", "link"), "junction");
  await expect(
    assertPhoneUploads([file(join(chat, "a1", "link", "secret.txt"))], chat),
  ).rejects.toThrow("Only files uploaded");
});

test("a file over the size cap is refused, and files never pass for a client that is not a phone", async () => {
  const big = join(chat, "a1", "big.bin");
  writeFileSync(big, "");
  truncateSync(big, PHONE_UPLOAD_MAX_BYTES + 1);
  await expect(assertPhoneUploads([file(big)], chat)).rejects.toThrow("larger than 100 MB");
  await expect(
    assertPhoneUploads([file(join(chat, "a1", "report.pdf"))], undefined),
  ).rejects.toThrow("Only images can be sent from a remote client");
});
