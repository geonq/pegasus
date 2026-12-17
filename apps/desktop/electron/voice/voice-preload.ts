import type { IpcRenderer } from "electron";
import { transcribeAudioIpc, type VoiceInputApi } from "../../contracts/voice";

/** The renderer's one voice call: a recording in, text out. No other audio or file access. */
export function createVoiceInputBridge(ipc: Pick<IpcRenderer, "invoke">): VoiceInputApi {
  return {
    transcribeAudio: (input) => ipc.invoke(transcribeAudioIpc, input),
  };
}
