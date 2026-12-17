/**
 * Voice input's pure parts: the PC's limits for `transcribeAudio`
 * (apps/desktop/contracts/voice.ts), the recording's MIME type, where dictated text lands in the
 * draft and what a failure says. The recorder itself lives in VoiceButton.tsx.
 */

/** The PC refuses larger or longer recordings (MAX_VOICE_AUDIO_BYTES, MAX_VOICE_SECONDS). */
export const VOICE_MAX_BYTES = 25 * 1024 * 1024;
export const VOICE_MAX_SECONDS = 10 * 60;

/** Containers the PC's decoder reads (VOICE_AUDIO_MIME_TYPES), by the recorder's file extension. */
const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  wav: "audio/wav",
  webm: "audio/webm",
  ogg: "audio/ogg",
  mp3: "audio/mpeg",
};

/** The MIME type of a recording file, or null when the PC could not read it. */
export function voiceMimeType(uri: string): string | null {
  const extension = /\.([a-z0-9]+)$/iu.exec(uri.split(/[?#]/u)[0] ?? "")?.[1]?.toLowerCase();
  return (extension && MIME_BY_EXTENSION[extension]) || null;
}

/** Why a finished recording cannot go to the PC, or null when it can. */
export function voiceRecordingProblem(bytes: number, durationMs: number): string | null {
  if (bytes <= 0) return "The recording is empty.";
  if (bytes > VOICE_MAX_BYTES) return "The recording is larger than 25 MB.";
  if (durationMs > VOICE_MAX_SECONDS * 1000 + 1000)
    return "The recording is longer than 10 minutes.";
  return null;
}

export interface Selection {
  readonly start: number;
  readonly end: number;
}

/** Puts dictated text at the cursor, with a space on each side where words would otherwise touch. */
export function insertAtCursor(
  draft: string,
  selection: Selection,
  text: string,
): { readonly draft: string; readonly cursor: number } {
  const start = Math.min(Math.max(selection.start, 0), draft.length);
  const end = Math.min(Math.max(selection.end, start), draft.length);
  const before = draft.slice(0, start);
  const after = draft.slice(end);
  const lead = before && !/\s$/u.test(before) ? " " : "";
  const trail = after && !/^\s/u.test(after) ? " " : "";
  return {
    draft: `${before}${lead}${text}${trail}${after}`,
    cursor: before.length + lead.length + text.length,
  };
}

/** What a failed transcription tells the person; the link's own messages already say what to do. */
export function voiceErrorMessage(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason);
  const code = (reason as { code?: unknown } | null)?.code;
  if (code === "unreachable" || code === "stopped" || code === "unpaired") return message;
  // A PC from before voice input answers the unknown method like this (remote-desktop-policy.ts).
  if (/method is not allowed/iu.test(message)) {
    return "Voice input needs a newer Pegasus on the PC.";
  }
  return `Voice input failed: ${message}`;
}

/** 0:07, 1:42, 10:00. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
