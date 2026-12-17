"""Pegasus voice input: a long-lived local Whisper worker.

Pegasus main (electron/voice/whisper-service.ts) starts it hidden, sends one recording at a time on
stdin and reads one JSON line per recording on stdout. Nothing leaves the machine: the model loads
from the local Hugging Face cache with downloads switched off.

  request:  {"id": 1, "mime": "audio/webm", "bytes": N}\n  followed by N raw bytes
  reply:    {"id": 1, "ok": true, "text": "...", "language": "de", "durationMs": 1234, "device": "cuda"}
            {"id": 1, "ok": false, "error": "..."}

It exits when stdin closes, which is also what happens when its parent dies: it can never outlive
Pegasus. Logs go to stderr; stdout is the protocol.
"""

import argparse
import io
import json
import os
import sys
import time

os.environ["HF_HUB_OFFLINE"] = "1"
SAMPLE_RATE = 16_000
# Windows Python does not search pip's NVIDIA wheel folders for DLLs; without these, CUDA fails
# with "cublas64_12.dll is not found" on the first transcription.
CUDA_DLL_SUBDIRS = (("cublas", "bin"), ("cudnn", "bin"), ("cuda_nvrtc", "bin"))
_dll_handles = []


def log(message):
    print(f"[whisper-worker] {message}", file=sys.stderr, flush=True)


def register_cuda_dlls(roots):
    if os.name != "nt":
        return
    for root in [r for r in roots.split(os.pathsep) if r]:
        for parts in CUDA_DLL_SUBDIRS:
            directory = os.path.join(root, *parts)
            if os.path.isdir(directory):
                os.environ["PATH"] = directory + os.pathsep + os.environ.get("PATH", "")
                _dll_handles.append(os.add_dll_directory(directory))


class Transcriber:
    def __init__(self, model_name, max_seconds):
        self.model_name = model_name
        self.max_seconds = max_seconds
        self.model = None
        self.device = None
        self.notice = None

    def load(self):
        import numpy as np
        from faster_whisper import WhisperModel

        started = time.monotonic()
        try:
            model = WhisperModel(
                self.model_name, device="cuda", compute_type="int8_float16", local_files_only=True
            )
            # CUDA libraries load lazily: a short warm-up proves they work before a real recording.
            list(model.transcribe(np.zeros(SAMPLE_RATE // 2, dtype=np.float32))[0])
            self.model, self.device = model, "cuda"
        except Exception as error:  # noqa: BLE001 - any GPU failure falls back to the CPU
            self.notice = f"The GPU is unavailable ({error}); voice input uses the CPU, which is slower."
            log(self.notice)
            self.model = WhisperModel(
                self.model_name, device="cpu", compute_type="int8", local_files_only=True
            )
            self.device = "cpu"
        log(f"model {self.model_name} loaded on {self.device} in {time.monotonic() - started:.1f}s")

    def transcribe(self, data):
        from faster_whisper.audio import decode_audio

        audio = decode_audio(io.BytesIO(data), sampling_rate=SAMPLE_RATE)
        seconds = len(audio) / SAMPLE_RATE
        # Checked before the model loads, so an over-long recording costs no GPU memory.
        if seconds > self.max_seconds:
            raise ValueError(f"The recording is longer than {self.max_seconds // 60} minutes.")
        if self.model is None:
            self.load()
        # No language is set: Whisper detects German, English or whatever was spoken.
        segments, info = self.model.transcribe(
            audio, beam_size=5, vad_filter=True, condition_on_previous_text=False
        )
        text = " ".join(segment.text.strip() for segment in segments).strip()
        reply = {
            "text": text,
            "language": info.language,
            "durationMs": round(seconds * 1000),
            "device": self.device,
        }
        if self.notice:
            reply["notice"] = self.notice
        return reply


def read_exact(stream, size):
    chunks, remaining = [], size
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            return None
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--cuda-dlls", default="")
    parser.add_argument("--max-seconds", type=int, default=600)
    parser.add_argument("--max-bytes", type=int, default=25 * 1024 * 1024)
    args = parser.parse_args()
    register_cuda_dlls(args.cuda_dlls)
    transcriber = Transcriber(args.model, args.max_seconds)
    stdin = sys.stdin.buffer
    while True:
        line = stdin.readline()
        if not line:
            return 0
        request = json.loads(line)
        size = int(request["bytes"])
        if size < 0 or size > args.max_bytes:
            return 2
        data = read_exact(stdin, size)
        if data is None:
            return 0
        try:
            reply = {"id": request["id"], "ok": True, **transcriber.transcribe(data)}
        except Exception as error:  # noqa: BLE001 - every failure is answered, never fatal
            reply = {"id": request["id"], "ok": False, "error": str(error)[:1000]}
        # ASCII escapes: Windows Python writes a pipe in the ANSI code page, so "ü" would reach
        # Pegasus (which reads UTF-8) as U+FFFD.
        sys.stdout.write(json.dumps(reply) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    sys.exit(main())
