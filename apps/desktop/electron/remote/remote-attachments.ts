import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { ComposerAttachment, ComposerFileAttachment } from "../../contracts/desktop-state";
import { SUPPORTED_COMPOSER_IMAGE_TYPES } from "../../contracts/composer-attachments";
import { expectComposerAttachments } from "../ipc/request-validation";
import { resolveAgentDir } from "../platform/agent-dir";

/** Same as MAX_UPLOAD_BYTES in crates/pegasus-host/src/remote/upload.rs. */
export const PHONE_UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
const MAX_REMOTE_ATTACHMENTS = 16;
const IMAGE_MIME_TYPES = new Set<string>(
  SUPPORTED_COMPOSER_IMAGE_TYPES.map((type) => type.mimeType),
);

/** `<.state>/phone-uploads`, where the host stores what a phone uploads (host.rs phone_uploads_dir). */
export function phoneUploadsRoot(agentDir = resolveAgentDir()): string {
  return join(dirname(agentDir), "phone-uploads");
}

/** Same as chat_folder in upload.rs. */
export function chatUploadsDir(root: string, workspaceId: string, sessionId: string): string {
  const digest = createHash("sha256").update(`${workspaceId}\n${sessionId}`).digest("hex");
  return join(root, digest.slice(0, 32));
}

/**
 * Images travel as bytes. Files only with `files` (sendText from a phone): their bytes were uploaded
 * to the PC first, and assertPhoneUploads checks the path once the chat is known.
 */
export function expectRemoteAttachments(
  value: unknown,
  files = false,
): readonly ComposerAttachment[] {
  if (Array.isArray(value) && value.length > MAX_REMOTE_ATTACHMENTS) {
    throw new TypeError(`At most ${MAX_REMOTE_ATTACHMENTS} attachments can be sent at once.`);
  }
  return expectComposerAttachments(value).map((attachment) => {
    if (attachment.id.length > 256 || attachment.name.length > 512) {
      throw new TypeError("Attachment name is too long.");
    }
    if (attachment.kind === "file") {
      if (!files) throw new TypeError("Only images can be sent from a remote client.");
      if (!isAbsolute(attachment.fsPath) || attachment.fsPath.length > 4_096) {
        throw new TypeError("File path is invalid.");
      }
      if (attachment.mimeType.length > 256) throw new TypeError("File type is invalid.");
      return {
        id: attachment.id,
        kind: "file",
        name: attachment.name,
        mimeType: attachment.mimeType,
        fsPath: attachment.fsPath,
        ...(attachment.sizeBytes === undefined ? {} : { sizeBytes: attachment.sizeBytes }),
      };
    }
    if (!IMAGE_MIME_TYPES.has(attachment.mimeType)) {
      throw new TypeError("Image type is not supported.");
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(attachment.data)) {
      throw new TypeError("Image data must be base64.");
    }
    return {
      id: attachment.id,
      kind: "image",
      name: attachment.name,
      mimeType: attachment.mimeType,
      data: attachment.data,
    };
  });
}

function inside(dir: string, target: string): boolean {
  const rel = relative(dir, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Each file must be a regular file the phone uploaded into this chat's folder, within the size cap. */
export async function assertPhoneUploads(
  attachments: readonly ComposerAttachment[],
  chatDir: string | undefined,
): Promise<void> {
  const files = attachments.filter(
    (attachment): attachment is ComposerFileAttachment => attachment.kind === "file",
  );
  if (files.length === 0) return;
  if (!chatDir) throw new TypeError("Only images can be sent from a remote client.");
  const refused = new TypeError("Only files uploaded from this phone to this chat can be sent.");
  const realDir = await realpath(chatDir).catch(() => {
    throw refused;
  });
  for (const file of files) {
    if (!inside(chatDir, file.fsPath)) throw refused;
    const real = await realpath(file.fsPath).catch(() => {
      throw refused;
    });
    if (!inside(realDir, real)) throw refused;
    const info = await stat(real);
    if (!info.isFile()) throw refused;
    if (info.size > PHONE_UPLOAD_MAX_BYTES) throw new TypeError("The file is larger than 100 MB.");
  }
}
