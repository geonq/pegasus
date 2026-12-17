import { useEffect, useRef, useState, type RefObject } from "react";
import type { TranscribeAudioResult } from "../../../../contracts/voice";
import { blobToBase64, insertAtCursor, useVoiceInput } from "./use-voice-input";
import "./voice-input.css";

const METER_BARS = 5;

/**
 * The composer's microphone. Click (or Ctrl/Cmd+Shift+Space in the composer) starts recording, a
 * second press stops and transcribes on the PC, and the text lands at the cursor for editing. It is
 * never sent by itself. Escape while recording throws the recording away.
 */
export function VoiceInputButton({
  composerRef,
  draft,
  setDraft,
}: {
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly draft: string;
  readonly setDraft: (draft: string) => void;
}) {
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [error, setError] = useState<string>();
  const voice = useVoiceInput({
    transcribe: (blob) => {
      setError(undefined);
      return transcribeBlob(blob);
    },
    onError: setError,
    onText: (text) => {
      const textarea = composerRef.current;
      const current = draftRef.current;
      const start = textarea?.selectionStart ?? current.length;
      const end = textarea?.selectionEnd ?? current.length;
      const next = insertAtCursor(current, start, end, text);
      setDraft(next.draft);
      requestAnimationFrame(() => {
        const field = composerRef.current;
        if (!field) return;
        field.focus();
        field.setSelectionRange(next.cursor, next.cursor);
      });
    },
  });

  // Escape discards a recording; the shortcut toggles it. Both work from anywhere in the window.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && voice.state.phase === "recording") {
        event.preventDefault();
        event.stopPropagation();
        voice.cancel();
        return;
      }
      if (isVoiceShortcut(event) && document.activeElement === composerRef.current) {
        event.preventDefault();
        voice.toggle();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [composerRef, voice]);

  const { phase } = voice.state;
  const label =
    phase === "recording"
      ? "Stop recording and transcribe"
      : phase === "transcribing"
        ? "Transcribing…"
        : "Dictate with voice";
  return (
    <div className="voice-input" data-state={phase}>
      {error && phase === "idle" ? (
        <span className="voice-input__error" role="alert" data-testid="voice-input-error">
          {error}
        </span>
      ) : null}
      {phase === "recording" ? (
        <span className="voice-input__status" role="status">
          <LevelMeter analyser={voice.analyser} />
          <Elapsed since={voice.state.startedAt} />
          <span className="voice-input__hint">Esc to cancel</span>
        </span>
      ) : phase === "transcribing" ? (
        <span className="voice-input__status" role="status">
          Transcribing…
        </span>
      ) : null}
      <button
        aria-label={label}
        aria-pressed={phase === "recording"}
        className="icon-button composer__attach voice-input__button"
        data-testid="voice-input"
        disabled={phase === "transcribing"}
        title={`${label} (${shortcutLabel()})`}
        type="button"
        onClick={() => {
          setError(undefined);
          voice.toggle();
        }}
      >
        {phase === "recording" ? <StopIcon /> : <MicIcon />}
      </button>
    </div>
  );
}

async function transcribeBlob(blob: Blob): Promise<TranscribeAudioResult> {
  const api = window.piApp;
  if (!api?.transcribeAudio) throw new Error("Voice input is not available here.");
  return api.transcribeAudio({ audio: await blobToBase64(blob), mimeType: blob.type });
}

export function isVoiceShortcut(
  event: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "shiftKey" | "altKey" | "code">,
): boolean {
  const mod = navigator.platform.startsWith("Mac") ? event.metaKey : event.ctrlKey;
  return mod && event.shiftKey && !event.altKey && event.code === "Space";
}

function shortcutLabel(): string {
  return navigator.platform.startsWith("Mac") ? "⇧⌘Space" : "Ctrl+Shift+Space";
}

function Elapsed({ since }: { readonly since: number }) {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(performance.now()), 250);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  const text = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return (
    <span className="voice-input__elapsed" aria-label={`Recording, ${text}`}>
      {text}
    </span>
  );
}

/** Bars scale with the input level. Reduced motion keeps the bars but drops their easing. */
function LevelMeter({ analyser }: { readonly analyser: () => AnalyserNode | undefined }) {
  const bars = useRef<(HTMLSpanElement | null)[]>([]);
  useEffect(() => {
    let frame = 0;
    const samples = new Uint8Array(512);
    const draw = () => {
      const node = analyser();
      if (node) {
        node.getByteTimeDomainData(samples);
        let peak = 0;
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample - 128));
        const level = Math.min(1, peak / 64);
        bars.current.forEach((bar, index) => {
          // The middle bar moves most, the outer ones less: reads as a level, not a spectrum.
          const weight = 1 - Math.abs(index - (METER_BARS - 1) / 2) / METER_BARS;
          if (bar) bar.style.transform = `scaleY(${Math.max(0.2, level * weight)})`;
        });
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [analyser]);
  return (
    <span className="voice-input__meter" aria-hidden="true">
      {Array.from({ length: METER_BARS }, (_, index) => (
        <span
          className="voice-input__bar"
          key={index}
          ref={(element) => {
            bars.current[index] = element;
          }}
        />
      ))}
    </span>
  );
}

function MicIcon() {
  return (
    <svg aria-hidden="true" fill="none" viewBox="0 0 20 20">
      <rect
        x="7.25"
        y="3"
        width="5.5"
        height="9"
        rx="2.75"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <path
        d="M4.75 9.5a5.25 5.25 0 0 0 10.5 0M10 14.75V17"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.6"
      />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg aria-hidden="true" fill="none" viewBox="0 0 20 20">
      <rect x="5.5" y="5.5" width="9" height="9" rx="1.6" fill="currentColor" />
    </svg>
  );
}
