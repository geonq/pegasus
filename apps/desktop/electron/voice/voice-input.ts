import { existsSync } from "node:fs";
import path from "node:path";
import { app, systemPreferences, type Session } from "electron";
import {
  decodeTranscribeAudioInput,
  transcribeAudioIpc,
  type TranscribeAudioInput,
  type TranscribeAudioResult,
} from "../../contracts/voice";
import { allowOwnMicrophone, type PermissionSession } from "./voice-permission";
import { WhisperService } from "./whisper-service";

/** The PC defaults: the clipper project's transcription venv and the model already in the HF cache. */
const DEFAULT_PYTHON =
  "D:\\Pi\\projects\\clipper\\pipeline\\.transcription-venv\\Scripts\\python.exe";
const DEFAULT_CUDA_DLL_ROOTS = [
  "D:\\Pi\\projects\\clipper\\pipeline\\.transcription-venv\\Lib\\site-packages\\nvidia",
  "D:\\Pi\\projects\\clipper\\.venv\\Lib\\site-packages\\nvidia",
];
const DEFAULT_MODEL = "mobiuslabsgmbh/faster-whisper-large-v3-turbo";
const DEFAULT_IDLE_MINUTES = 5;

/** The composer's microphone for this app's pages only; macOS also asks the user once. */
export function allowAppMicrophone(target: Session, isAppUrl: (url: string) => boolean): void {
  allowOwnMicrophone(target as unknown as PermissionSession, isAppUrl, () =>
    process.platform === "darwin"
      ? systemPreferences.askForMediaAccess("microphone")
      : Promise.resolve(true),
  );
}

/** Paths come from PEGASUS_VOICE_* when set, else the PC defaults above. */
export function createWhisperService(env: NodeJS.ProcessEnv = process.env): WhisperService {
  const idleMinutes = Number(env.PEGASUS_VOICE_IDLE_MINUTES);
  return new WhisperService({
    python: env.PEGASUS_VOICE_PYTHON?.trim() || DEFAULT_PYTHON,
    script:
      env.PEGASUS_VOICE_WORKER?.trim() ||
      (app.isPackaged
        ? path.join(process.resourcesPath, "whisper-worker.py")
        : path.join(__dirname, "..", "..", "resources", "whisper-worker.py")),
    model: env.PEGASUS_VOICE_MODEL?.trim() || DEFAULT_MODEL,
    cudaDllRoots: (env.PEGASUS_VOICE_CUDA_DLLS?.split(path.delimiter) ?? DEFAULT_CUDA_DLL_ROOTS)
      .map((root) => root.trim())
      .filter((root) => root && existsSync(root)),
    idleMs: (idleMinutes > 0 ? idleMinutes : DEFAULT_IDLE_MINUTES) * 60_000,
  });
}

/** The PC transcribes locally; a remote client's preload sends recordings to the PC instead. */
export function registerVoiceIpc(
  handleMainFrame: <Input, Result>(
    channel: string,
    decode: (raw: unknown) => Input,
    handler: (input: Input) => Result,
  ) => void,
  transcribe: (input: TranscribeAudioInput) => Promise<TranscribeAudioResult>,
): void {
  handleMainFrame(transcribeAudioIpc, decodeTranscribeAudioInput, transcribe);
}
