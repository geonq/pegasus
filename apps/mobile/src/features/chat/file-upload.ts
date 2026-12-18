import type { Pairing } from "../../api/types.ts";

/** The PC refuses larger files (MAX_UPLOAD_BYTES in crates/pegasus-host/src/remote/upload.rs). */
export const FILE_MAX_BYTES = 100 * 1024 * 1024;
export const FILES_MAX_COUNT = 8;

export interface FileAttachment {
  readonly id: string;
  readonly kind: "file";
  readonly name: string;
  readonly mimeType: string;
  readonly fsPath: string;
  readonly sizeBytes: number;
}

/** A file in the composer: on its way to the PC, there, or refused. */
export type FileChip =
  | {
      readonly id: string;
      readonly state: "uploading";
      readonly name: string;
      readonly sent: number;
      readonly total: number;
    }
  | { readonly id: string; readonly state: "ready"; readonly attachment: FileAttachment }
  | {
      readonly id: string;
      readonly state: "failed";
      readonly name: string;
      readonly error: string;
    };

export interface PickedFile {
  readonly name: string;
  readonly size?: number | undefined;
}

/** Why a picked file cannot join the composer, or null when it can. */
export function fileProblem(chips: readonly FileChip[], file: PickedFile): string | null {
  if (chips.filter((chip) => chip.state !== "failed").length >= FILES_MAX_COUNT) {
    return `At most ${FILES_MAX_COUNT} files per message.`;
  }
  if (file.size === 0) return `${file.name} is empty.`;
  if (file.size !== undefined && file.size > FILE_MAX_BYTES) {
    return `${file.name} is larger than 100 MB.`;
  }
  return null;
}

export function readyFiles(chips: readonly FileChip[]): FileAttachment[] {
  return chips.flatMap((chip) => (chip.state === "ready" ? [chip.attachment] : []));
}

export function uploading(chips: readonly FileChip[]): boolean {
  return chips.some((chip) => chip.state === "uploading");
}

export function progressLabel(sent: number, total: number): string {
  if (total <= 0) return "Uploading…";
  return `${Math.min(100, Math.floor((sent / total) * 100))}%`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The upload request for one chat; header values are percent-encoded (names may be any Unicode). */
export function uploadRequest(
  pairing: Pairing,
  target: { readonly workspaceId: string; readonly sessionId: string },
  name: string,
): { readonly url: string; readonly headers: Record<string, string> } {
  return {
    url: `${pairing.url}/v1/phone/upload`,
    headers: {
      Authorization: `Bearer ${pairing.token}`,
      "Content-Type": "application/octet-stream",
      "X-Pegasus-Workspace": encodeURIComponent(target.workspaceId),
      "X-Pegasus-Session": encodeURIComponent(target.sessionId),
      "X-Pegasus-Name": encodeURIComponent(name),
    },
  };
}

/** The attachment the PC's reply describes, or the reason it failed in words the person can act on. */
export function parseUploadReply(
  status: number,
  body: string,
  id: string,
  mimeType: string,
  hostName: string,
): { readonly attachment: FileAttachment } | { readonly error: string } {
  let parsed: { result?: Record<string, unknown>; error?: { message?: unknown } } = {};
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    // a non-JSON reply falls through to the status
  }
  const result = parsed.result;
  if (status === 200 && result && typeof result.fsPath === "string" && result.fsPath) {
    return {
      attachment: {
        id,
        kind: "file",
        name: typeof result.name === "string" && result.name ? result.name : "file",
        mimeType,
        fsPath: result.fsPath,
        sizeBytes: typeof result.sizeBytes === "number" ? result.sizeBytes : 0,
      },
    };
  }
  const message = parsed.error?.message;
  if (typeof message === "string" && message) return { error: message };
  if (status === 404) return { error: "File upload needs a newer Pegasus on the PC." };
  if (status === 401) return { error: `${hostName} refused this phone. Pair it again.` };
  return { error: `${hostName} could not take the file (HTTP ${status}).` };
}
