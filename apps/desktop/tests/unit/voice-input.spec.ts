import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { decodeTranscribeAudioInput, MAX_VOICE_AUDIO_BYTES } from "../../contracts/voice";
import { WhisperService } from "../../electron/voice/whisper-service";
import { allowOwnMicrophone, type PermissionSession } from "../../electron/voice/voice-permission";
import { validateRemoteDesktopInvocation } from "../../electron/remote/remote-desktop-policy";
import { insertAtCursor } from "../../src/features/conversation/voice/use-voice-input";

const FAKE_WORKER = resolve(__dirname, "..", "fixtures", "fake-whisper-worker.mjs");
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

function fakeService(idleMs = 60_000) {
  const spawned: number[] = [];
  const service = new WhisperService({
    python: process.execPath,
    script: FAKE_WORKER,
    model: "unused",
    cudaDllRoots: [],
    idleMs,
    spawnWorker: (command, args) => {
      const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      spawned.push(child.pid ?? -1);
      return child;
    },
  });
  return { service, spawned };
}

test("the worker protocol frames recordings in order and answers each one", async () => {
  const { service, spawned } = fakeService();
  try {
    const [first, second] = await Promise.all([
      service.transcribe({ audio: b64("eins"), mimeType: "audio/webm" }),
      service.transcribe({ audio: b64("zwei zwei"), mimeType: "audio/wav" }),
    ]);
    expect(first).toEqual({ text: "heard eins", language: "de", durationMs: 1000 });
    expect(second.text).toBe("heard zwei zwei");
    // One long-lived worker answers both: the model is loaded once.
    expect(spawned).toHaveLength(1);
  } finally {
    service.stop();
  }
});

test("a failed recording rejects without stopping the next one", async () => {
  const { service } = fakeService();
  try {
    await expect(
      service.transcribe({ audio: b64("FAIL"), mimeType: "audio/webm" }),
    ).rejects.toThrow("decoder failed");
    await expect(
      service.transcribe({ audio: b64("ok"), mimeType: "audio/webm" }),
    ).resolves.toMatchObject({
      text: "heard ok",
    });
  } finally {
    service.stop();
  }
});

test("a crashed worker rejects the recording and the next one starts a fresh worker", async () => {
  const { service, spawned } = fakeService();
  try {
    await expect(
      service.transcribe({ audio: b64("CRASH"), mimeType: "audio/webm" }),
    ).rejects.toThrow(/stopped \(exit 3\)/);
    await expect(
      service.transcribe({ audio: b64("again"), mimeType: "audio/webm" }),
    ).resolves.toMatchObject({
      text: "heard again",
    });
    expect(spawned).toHaveLength(2);
  } finally {
    service.stop();
  }
});

test("the worker stops after the idle time and frees its process", async () => {
  const { service, spawned } = fakeService(300);
  await service.transcribe({ audio: b64("x"), mimeType: "audio/webm" });
  expect(service.running).toBe(true);
  await expect.poll(() => service.running, { timeout: 5_000 }).toBe(false);
  // The process itself exited (closing stdin ends it), not only our handle to it.
  await expect
    .poll(() => {
      try {
        process.kill(spawned[0]!, 0);
        return "alive";
      } catch {
        return "gone";
      }
    })
    .toBe("gone");
});

test("caps: size, type, base64 and unknown fields are refused before any worker starts", () => {
  expect(
    decodeTranscribeAudioInput({ audio: b64("hi"), mimeType: "audio/webm;codecs=opus" }),
  ).toEqual({
    audio: b64("hi"),
    mimeType: "audio/webm",
  });
  const tooBig = "A".repeat(Math.ceil(MAX_VOICE_AUDIO_BYTES / 3) * 4 + 4);
  expect(() => decodeTranscribeAudioInput({ audio: tooBig, mimeType: "audio/webm" })).toThrow(
    "larger than 25 MB",
  );
  expect(() => decodeTranscribeAudioInput({ audio: b64("hi"), mimeType: "video/mp4" })).toThrow(
    "not supported",
  );
  expect(() =>
    decodeTranscribeAudioInput({ audio: "not base64!", mimeType: "audio/webm" }),
  ).toThrow("base64");
  expect(() =>
    decodeTranscribeAudioInput({ audio: b64("hi"), mimeType: "audio/webm", path: "C:\\x" }),
  ).toThrow("unknown fields");
});

test("the remote method validates through the same caps", () => {
  const scope = new Set(["workspace"]);
  expect(
    validateRemoteDesktopInvocation(
      "transcribeAudio",
      [{ audio: b64("hi"), mimeType: "audio/mp4" }],
      scope,
    ),
  ).toEqual({ method: "transcribeAudio", args: [{ audio: b64("hi"), mimeType: "audio/mp4" }] });
  expect(() => validateRemoteDesktopInvocation("transcribeAudio", [], scope)).toThrow();
  expect(() =>
    validateRemoteDesktopInvocation(
      "transcribeAudio",
      [{ audio: b64("hi"), mimeType: "text/plain" }],
      scope,
    ),
  ).toThrow("not supported");
});

test("microphone permission: own page allowed, other origins and video denied, others unchanged", async () => {
  let request: Parameters<PermissionSession["setPermissionRequestHandler"]>[0] | undefined;
  let check: Parameters<PermissionSession["setPermissionCheckHandler"]>[0] | undefined;
  const appUrl = "file:///C:/app/out/renderer/index.html";
  allowOwnMicrophone(
    {
      setPermissionRequestHandler: (handler) => (request = handler),
      setPermissionCheckHandler: (handler) => (check = handler),
    },
    (url) => url === appUrl,
  );
  const ask = (permission: string, url: string, mediaTypes: string[]) =>
    new Promise<boolean>((done) =>
      request!({ getURL: () => url }, permission, done, { requestingUrl: url, mediaTypes }),
    );
  expect(await ask("media", appUrl, ["audio"])).toBe(true);
  expect(await ask("media", "pi-extension://frame/index.html", ["audio"])).toBe(false);
  expect(await ask("media", "https://example.com/", ["audio"])).toBe(false);
  expect(await ask("media", appUrl, ["audio", "video"])).toBe(false);
  expect(await ask("notifications", "https://example.com/", [])).toBe(true);
  expect(check!(null, "media", "file://", { requestingUrl: appUrl, mediaType: "audio" })).toBe(
    true,
  );
  expect(check!(null, "media", "https://example.com", { mediaType: "audio" })).toBe(false);
  expect(check!(null, "media", "file://", { requestingUrl: appUrl, mediaType: "video" })).toBe(
    false,
  );
});

test("dictated text lands at the cursor with spaces only where words would touch", () => {
  expect(insertAtCursor("Bitte  prüfen", 6, 6, "die Tests")).toEqual({
    draft: "Bitte die Tests prüfen",
    cursor: 15,
  });
  expect(insertAtCursor("", 0, 0, "hello")).toEqual({ draft: "hello", cursor: 5 });
  expect(insertAtCursor("fix bug", 4, 7, "the crash")).toEqual({
    draft: "fix the crash",
    cursor: 13,
  });
});
