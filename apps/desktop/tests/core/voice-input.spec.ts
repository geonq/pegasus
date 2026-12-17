import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import {
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  openNewThread,
  seedAgentDir,
} from "../helpers/electron-app";

const FAKE_WORKER = resolve(__dirname, "..", "fixtures", "fake-whisper-worker.mjs");

test("dictation records, shows its states, and puts the text at the cursor without sending", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspacePath = await makeWorkspace("voice-input-workspace");
  await seedAgentDir(agentDir);
  // The real WhisperService runs; the stand-in worker answers instead of the model.
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    testMode: "background",
    envOverrides: {
      PEGASUS_VOICE_PYTHON: process.execPath,
      PEGASUS_VOICE_WORKER: FAKE_WORKER,
      PEGASUS_VOICE_CUDA_DLLS: "",
      FAKE_WHISPER_TEXT: "die Tests",
      FAKE_WHISPER_DELAY_MS: "1500",
    },
  });

  try {
    const window = await harness.firstWindow();
    await openNewThread(window);
    await window.evaluate(() => globalThis.window.piApp?.setThemeMode("dark"));
    await expect
      .poll(() => window.evaluate(() => document.documentElement.classList.contains("dark")))
      .toBe(true);
    // A fake microphone: a tone from an oscillator, so MediaRecorder and the level meter get audio.
    await window.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const context = new AudioContext();
        const oscillator = context.createOscillator();
        const destination = context.createMediaStreamDestination();
        oscillator.connect(destination);
        oscillator.start();
        return destination.stream;
      };
    });
    const sessionsBefore = (await getDesktopState(window)).workspaces.flatMap(
      (w) => w.sessions,
    ).length;

    const composer = window.getByTestId("new-thread-composer");
    const mic = window.locator(".new-thread").getByTestId("voice-input");
    const proof = (name: string) => window.screenshot({ path: test.info().outputPath(name) });
    await composer.fill("Bitte  prüfen");
    await composer.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(6, 6));
    await expect(mic).toHaveAttribute("aria-label", "Dictate with voice");
    await proof("voice-idle-dark.png");

    // Escape throws a recording away: nothing is transcribed or inserted.
    await mic.click();
    await expect(mic).toHaveAttribute("aria-label", "Stop recording and transcribe");
    await window.keyboard.press("Escape");
    await expect(mic).toHaveAttribute("aria-label", "Dictate with voice");
    await expect(composer).toHaveValue("Bitte  prüfen");

    await composer.evaluate((field: HTMLTextAreaElement) => {
      field.focus();
      field.setSelectionRange(6, 6);
    });
    await mic.click();
    await expect(mic).toHaveAttribute("aria-pressed", "true");
    // The elapsed time moves while recording (a background window may skip a second).
    await expect(window.locator(".voice-input__elapsed")).toHaveText(/^0:0[1-9]$/u, {
      timeout: 5_000,
    });
    await proof("voice-recording-dark.png");
    await mic.click();
    await expect(mic).toHaveAttribute("aria-label", "Transcribing…");
    await expect(mic).toBeDisabled();
    await proof("voice-transcribing-dark.png");

    await expect(composer).toHaveValue("Bitte die Tests prüfen", { timeout: 15_000 });
    await expect(mic).toHaveAttribute("aria-label", "Dictate with voice");
    await expect(composer).toBeFocused();
    // Inserted, never sent: no chat started and the new-thread composer still holds the draft.
    const sessionsAfter = (await getDesktopState(window)).workspaces.flatMap(
      (w) => w.sessions,
    ).length;
    expect(sessionsAfter).toBe(sessionsBefore);
    await expect(window.getByTestId("voice-input-error")).toHaveCount(0);
  } finally {
    await harness.close();
  }
});
