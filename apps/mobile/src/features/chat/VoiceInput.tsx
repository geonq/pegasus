import {
  AudioQuality,
  IOSOutputFormat,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  type RecordingOptions,
  type RecordingStatus,
} from "expo-audio";
import { File } from "expo-file-system";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  StyleSheet,
  Text,
  View,
  type TextInputInstance,
  type TextInputSelectionChangeEvent,
} from "react-native";
import { usePegasusStore } from "../../state/PegasusProvider";
import { hitSize, maxFontScale, radius, spacing, text, usePalette } from "../../theme";
import { Icon, PressableScale } from "../../ui";
import {
  formatElapsed,
  insertAtCursor,
  voiceErrorMessage,
  voiceMimeType,
  voiceRecordingProblem,
  VOICE_MAX_SECONDS,
  type Selection,
} from "./voice";

interface TranscribeAudioResult {
  readonly text: string;
  readonly language: string;
  readonly durationMs: number;
  readonly notice?: string;
}

/** Speech, not music: mono 16 kHz AAC (Whisper's own rate), about 2.4 MB for the 10-minute cap. */
const VOICE_RECORDING: RecordingOptions = {
  extension: ".m4a",
  sampleRate: 16_000,
  numberOfChannels: 1,
  bitRate: 32_000,
  android: { outputFormat: "mpeg4", audioEncoder: "aac" },
  ios: { outputFormat: IOSOutputFormat.MPEG4AAC, audioQuality: AudioQuality.MEDIUM },
  web: { mimeType: "audio/webm" },
};

/** `starting` covers the permission prompt and the recorder's start-up. */
export type VoicePhase = "idle" | "starting" | "recording" | "transcribing";

export interface VoiceInput {
  readonly phase: VoicePhase;
  readonly startedAt: number;
  readonly toggle: () => void;
  readonly cancel: () => void;
  readonly onSelectionChange: (event: TextInputSelectionChangeEvent) => void;
}

/**
 * The composer's dictation, like the desktop's (apps/desktop/src/features/conversation/voice): tap
 * to record, tap again to transcribe on the PC's Whisper (`transcribeAudio`), and the text lands at
 * the cursor for editing. It is never sent by itself; Cancel throws the recording away.
 */
export function useVoiceInput(
  input: RefObject<TextInputInstance | null>,
  draft: RefObject<string>,
  setDraft: (draft: string) => void,
  onError: (message: string | null) => void,
): VoiceInput {
  const store = usePegasusStore();
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [startedAt, setStartedAt] = useState(0);
  const selection = useRef<Selection>({ start: 0, end: 0 });
  // The recording in progress; finishing clears it, so a second stop or the limit runs once.
  const take = useRef<{ startedAt: number } | null>(null);
  const latest = useRef({ store, setDraft, onError });
  latest.current = { store, setDraft, onError };

  const finish = useRef<(discard: boolean) => Promise<void>>(async () => undefined);
  // The 10-minute limit stops the recorder natively; its finished event transcribes what it has.
  const onStatus = useCallback((status: RecordingStatus) => {
    if (!status.isFinished || !take.current) return;
    if (status.hasError) latest.current.onError(`Recording failed: ${status.error ?? "unknown"}`);
    void finish.current(status.hasError);
  }, []);
  const recorder = useAudioRecorder(VOICE_RECORDING, onStatus);

  finish.current = async (discard: boolean) => {
    const current = take.current;
    if (!current) return;
    take.current = null;
    const durationMs = Date.now() - current.startedAt;
    let uri: string | null = null;
    try {
      await recorder.stop();
      uri = recorder.uri;
    } catch {
      // Stopped by the limit, or released on unmount (which stops it natively).
      try {
        uri = recorder.uri;
      } catch {
        uri = null;
      }
    }
    setAudioModeAsync({ allowsRecording: false }).catch(() => undefined);
    if (discard || !uri) {
      forget(uri);
      setPhase("idle");
      return;
    }
    setPhase("transcribing");
    const { store, setDraft, onError } = latest.current;
    try {
      const file = new File(uri);
      const mimeType = voiceMimeType(uri);
      const problem = mimeType
        ? voiceRecordingProblem(file.size, durationMs)
        : "The recording format is not supported.";
      if (problem) throw new Error(problem);
      const audio = await file.base64();
      const result = await store.call<TranscribeAudioResult>("transcribeAudio", [
        { audio, mimeType },
      ]);
      if (result.notice) onError(result.notice);
      const said = result.text.trim();
      if (said) {
        const next = insertAtCursor(draft.current, selection.current, said);
        setDraft(next.draft);
        selection.current = { start: next.cursor, end: next.cursor };
        input.current?.focus();
        setTimeout(() => input.current?.setSelection(next.cursor, next.cursor), 0);
      }
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    } catch (reason) {
      onError(voiceErrorMessage(reason));
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => undefined);
    } finally {
      forget(uri);
      setPhase("idle");
    }
  };

  const start = async () => {
    const permission = await requestRecordingPermissionsAsync();
    if (!permission.granted) {
      setPhase("idle");
      latest.current.onError(
        "Pegasus may not use the microphone. Allow it in Settings › Pegasus › Microphone.",
      );
      return;
    }
    await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
    await recorder.prepareToRecordAsync();
    recorder.record({ forDuration: VOICE_MAX_SECONDS });
    const now = Date.now();
    take.current = { startedAt: now };
    setStartedAt(now);
    setPhase("recording");
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
  };

  const toggle = () => {
    latest.current.onError(null);
    if (phase === "recording") void finish.current(false);
    else if (phase === "idle") {
      setPhase("starting");
      start().catch((reason: unknown) => {
        take.current = null;
        setPhase("idle");
        setAudioModeAsync({ allowsRecording: false }).catch(() => undefined);
        const message = reason instanceof Error ? reason.message : String(reason);
        latest.current.onError(`The microphone is unavailable: ${message}`);
      });
    }
  };

  // Leaving the chat must not leave the microphone on.
  useEffect(
    () => () => {
      if (take.current) void finish.current(true);
    },
    [],
  );

  return {
    phase,
    startedAt,
    toggle,
    cancel: () => void finish.current(true),
    onSelectionChange: (event) => {
      selection.current = event.nativeEvent.selection;
    },
  };
}

function forget(uri: string | null) {
  if (!uri) return;
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {
    // The system clears the cache folder anyway.
  }
}

/** The mic in the composer's toolbar; a checkmark while recording (stop and transcribe). */
export function VoiceButton({ voice, disabled }: { voice: VoiceInput; disabled: boolean }) {
  const palette = usePalette();
  const recording = voice.phase === "recording";
  const busy = voice.phase === "transcribing" || voice.phase === "starting";
  const off = (disabled && !recording) || busy;
  return (
    <PressableScale
      accessibilityHint={recording ? undefined : "Records you and types what you said"}
      accessibilityLabel={
        recording
          ? "Stop recording and transcribe"
          : voice.phase === "transcribing"
            ? "Transcribing"
            : "Dictate"
      }
      accessibilityRole="button"
      accessibilityState={{ disabled: off, busy }}
      disabled={off}
      hitSlop={4}
      onPress={voice.toggle}
      style={[styles.round, { opacity: off ? 0.45 : 1 }]}
    >
      <View
        style={[
          styles.roundFill,
          recording
            ? { backgroundColor: palette.danger }
            : { borderWidth: StyleSheet.hairlineWidth, borderColor: palette.borderHeavy },
        ]}
      >
        <Icon
          color={recording ? palette.onAccent : palette.textMuted}
          name={recording ? "checkmark" : "mic"}
          size={15}
          weight="semibold"
        />
      </View>
    </PressableScale>
  );
}

/** Above the toolbar while dictating: the elapsed time and Cancel, or "Transcribing…". */
export function VoiceStatus({ voice }: { voice: VoiceInput }) {
  const palette = usePalette();
  const recording = voice.phase === "recording";
  return (
    <View accessibilityLiveRegion="polite" style={styles.status}>
      {recording ? <View style={[styles.dot, { backgroundColor: palette.danger }]} /> : null}
      <Text
        maxFontSizeMultiplier={maxFontScale.chrome}
        style={[text.footnote, styles.statusText, { color: palette.textMuted }]}
      >
        {recording ? <Elapsed since={voice.startedAt} /> : "Transcribing…"}
      </Text>
      {recording ? (
        <PressableScale
          accessibilityHint="Throws the recording away"
          accessibilityLabel="Cancel recording"
          accessibilityRole="button"
          onPress={voice.cancel}
          style={styles.cancel}
        >
          <Text
            maxFontSizeMultiplier={maxFontScale.chrome}
            style={[text.subheadline, styles.semibold, { color: palette.accentText }]}
          >
            Cancel
          </Text>
        </PressableScale>
      ) : null}
    </View>
  );
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return `Recording ${formatElapsed(now - since)}`;
}

const styles = StyleSheet.create({
  semibold: { fontWeight: "600" },
  status: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.sm,
    minHeight: hitSize.min,
  },
  statusText: { flex: 1, minWidth: 0, fontVariant: ["tabular-nums"] },
  dot: { width: 8, height: 8, borderRadius: radius.pill },
  cancel: { minHeight: hitSize.min, justifyContent: "center", paddingHorizontal: spacing.sm },
  round: {
    width: hitSize.min,
    height: hitSize.min,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
  roundFill: {
    width: 32,
    height: 32,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
});
