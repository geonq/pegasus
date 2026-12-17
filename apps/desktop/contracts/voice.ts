/**
 * Voice input: a recording goes to the PC's local Whisper worker and comes back as text. The same
 * shape travels over local IPC, the Mac's remote client and the phone's `/v1/invoke`, so the audio
 * is base64 (JSON-safe) everywhere.
 */
export interface TranscribeAudioInput {
  /** The recording, base64-encoded. */
  readonly audio: string;
  readonly mimeType: string;
}

export interface TranscribeAudioResult {
  readonly text: string;
  /** Whisper's detected language code, for example "de" or "en". */
  readonly language: string;
  readonly durationMs: number;
  /** Set when the GPU failed and the worker fell back to the CPU. */
  readonly notice?: string;
}

/** The renderer's way to the transcriber; on the Mac the preload forwards it to the PC instead. */
export interface VoiceInputApi {
  transcribeAudio(input: TranscribeAudioInput): Promise<TranscribeAudioResult>;
}

export const transcribeAudioIpc = "pi-gui:transcribe-audio";

export const MAX_VOICE_AUDIO_BYTES = 25 * 1024 * 1024;
export const MAX_VOICE_SECONDS = 10 * 60;
const MAX_VOICE_BASE64_LENGTH = Math.ceil(MAX_VOICE_AUDIO_BYTES / 3) * 4;

/** Containers the worker's decoder (PyAV/ffmpeg) reads; the browser records webm/opus or mp4. */
export const VOICE_AUDIO_MIME_TYPES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
  "audio/x-m4a",
]);

export function decodeTranscribeAudioInput(value: unknown): TranscribeAudioInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("transcribeAudio expects { audio, mimeType }.");
  }
  const { audio, mimeType, ...extra } = value as Record<string, unknown>;
  if (Object.keys(extra).length > 0) throw new TypeError("transcribeAudio has unknown fields.");
  // "audio/webm;codecs=opus" is checked by its container type.
  const container = typeof mimeType === "string" ? mimeType.split(";")[0]!.trim() : "";
  if (!VOICE_AUDIO_MIME_TYPES.has(container)) {
    throw new TypeError("The audio type is not supported.");
  }
  if (typeof audio !== "string" || audio.length === 0) {
    throw new TypeError("The recording is empty.");
  }
  if (audio.length > MAX_VOICE_BASE64_LENGTH) {
    throw new TypeError(`The recording is larger than ${MAX_VOICE_AUDIO_BYTES / 1024 / 1024} MB.`);
  }
  if (audio.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(audio)) {
    throw new TypeError("The recording must be base64.");
  }
  return { audio, mimeType: container };
}
