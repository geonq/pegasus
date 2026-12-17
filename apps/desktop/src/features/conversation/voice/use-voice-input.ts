import { useCallback, useEffect, useRef, useState } from "react";
import type { TranscribeAudioResult } from "../../../../contracts/voice";
import { MAX_VOICE_AUDIO_BYTES, MAX_VOICE_SECONDS } from "../../../../contracts/voice";

export type VoiceInputState =
  | { readonly phase: "idle" }
  | { readonly phase: "recording"; readonly startedAt: number }
  | { readonly phase: "transcribing" };

interface Recording {
  readonly stream: MediaStream;
  readonly recorder: MediaRecorder;
  readonly context: AudioContext;
  readonly analyser: AnalyserNode;
  readonly chunks: Blob[];
  readonly limit: ReturnType<typeof setTimeout>;
  discard: boolean;
}

/**
 * Records from the microphone and hands the text to `onText`. Tap to start, tap again to stop and
 * transcribe; `cancel` (Escape) stops and throws the recording away. Nothing is ever sent.
 */
export function useVoiceInput({
  transcribe,
  onText,
  onError,
}: {
  readonly transcribe: (blob: Blob) => Promise<TranscribeAudioResult>;
  readonly onText: (text: string) => void;
  readonly onError: (message: string) => void;
}) {
  const [state, setState] = useState<VoiceInputState>({ phase: "idle" });
  const recording = useRef<Recording | undefined>(undefined);
  const callbacks = useRef({ transcribe, onText, onError });
  callbacks.current = { transcribe, onText, onError };

  const release = useCallback((current: Recording) => {
    clearTimeout(current.limit);
    for (const track of current.stream.getTracks()) track.stop();
    void current.context.close().catch(() => undefined);
    if (recording.current === current) recording.current = undefined;
  }, []);

  const finish = useCallback(
    async (current: Recording) => {
      release(current);
      if (current.discard) {
        setState({ phase: "idle" });
        return;
      }
      const blob = new Blob(current.chunks, { type: current.recorder.mimeType || "audio/webm" });
      if (blob.size === 0) {
        setState({ phase: "idle" });
        return;
      }
      if (blob.size > MAX_VOICE_AUDIO_BYTES) {
        setState({ phase: "idle" });
        callbacks.current.onError("The recording is larger than 25 MB.");
        return;
      }
      setState({ phase: "transcribing" });
      try {
        const result = await callbacks.current.transcribe(blob);
        if (result.notice) callbacks.current.onError(result.notice);
        if (result.text.trim()) callbacks.current.onText(result.text.trim());
      } catch (error) {
        callbacks.current.onError(
          `Voice input failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        setState({ phase: "idle" });
      }
    },
    [release],
  );

  const start = useCallback(async () => {
    if (recording.current) return;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      callbacks.current.onError(
        `The microphone is unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    let context: AudioContext;
    let analyser: AnalyserNode;
    let recorder: MediaRecorder;
    try {
      context = new AudioContext();
      analyser = context.createAnalyser();
      analyser.fftSize = 512;
      context.createMediaStreamSource(stream).connect(analyser);
      recorder = new MediaRecorder(stream);
    } catch (error) {
      // The microphone must not stay on when recording cannot start.
      for (const track of stream.getTracks()) track.stop();
      throw error;
    }
    const current: Recording = {
      stream,
      recorder,
      context,
      analyser,
      chunks: [],
      // The PC refuses recordings over ten minutes, so stop there instead of losing the take.
      limit: setTimeout(
        () => recorder.state !== "inactive" && recorder.stop(),
        MAX_VOICE_SECONDS * 1000,
      ),
      discard: false,
    };
    recorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) current.chunks.push(event.data);
    });
    recorder.addEventListener("stop", () => {
      finish(current).catch(reportTo(callbacks));
    });
    recording.current = current;
    recorder.start(1000);
    setState({ phase: "recording", startedAt: performance.now() });
  }, [finish]);

  const stop = useCallback(() => {
    const current = recording.current;
    if (current && current.recorder.state !== "inactive") current.recorder.stop();
  }, []);

  const cancel = useCallback(() => {
    const current = recording.current;
    if (!current) return false;
    current.discard = true;
    if (current.recorder.state !== "inactive") current.recorder.stop();
    else finish(current).catch(reportTo(callbacks));
    return true;
  }, [finish]);

  const toggle = useCallback(() => {
    if (state.phase === "recording") stop();
    else if (state.phase === "idle") start().catch(reportTo(callbacks));
  }, [start, state.phase, stop]);

  // Leaving the chat or closing the window must not leave the microphone on.
  useEffect(
    () => () => {
      const current = recording.current;
      if (!current) return;
      current.discard = true;
      if (current.recorder.state !== "inactive") current.recorder.stop();
      release(current);
    },
    [release],
  );

  return {
    state,
    toggle,
    cancel,
    analyser: () => recording.current?.analyser,
  };
}

/** A recording step that throws (an AudioContext or MediaRecorder the platform refuses) shows its error. */
function reportTo(callbacks: {
  readonly current: { readonly onError: (message: string) => void };
}) {
  return (error: unknown) =>
    callbacks.current.onError(
      `Voice input failed: ${error instanceof Error ? error.message : String(error)}`,
    );
}

/** Reads the recorder's blob as the base64 the IPC and remote API carry. */
export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const step = 0x8000;
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step));
  }
  return btoa(binary);
}

/** Puts dictated text at the cursor, with a space on each side where words would otherwise touch. */
export function insertAtCursor(
  draft: string,
  selectionStart: number,
  selectionEnd: number,
  text: string,
): { readonly draft: string; readonly cursor: number } {
  const before = draft.slice(0, selectionStart);
  const after = draft.slice(selectionEnd);
  const lead = before && !/\s$/u.test(before) ? " " : "";
  const trail = after && !/^\s/u.test(after) ? " " : "";
  const inserted = `${lead}${text}${trail}`;
  return { draft: before + inserted + after, cursor: before.length + lead.length + text.length };
}
