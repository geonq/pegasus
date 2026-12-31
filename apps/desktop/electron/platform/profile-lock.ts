import { app, dialog } from "electron";
import {
  acquireProfileOwnerLock,
  ProfileLeasedError,
  type ProfileOwnerLock,
} from "@pi-gui/pi-sdk-driver";
import { flushEventLogSync, logEvent } from "../diagnostics/event-log";
import { killDescendants } from "../runtime-worker-children";
import { resolveAppTestMode, type AppTestMode } from "./app-test-mode";

export interface ProfileLockLifecycle {
  acquire(profileDir: string): Promise<boolean>;
  hasLock(): boolean;
  release(): Promise<void> | undefined;
  releaseForQuit(onDone: () => void): void;
}

export function createProfileLockLifecycle(appTestMode: AppTestMode): ProfileLockLifecycle {
  let lock: ProfileOwnerLock | undefined;

  function refuseProfile(message: string): void {
    console.error(`[main] ${message}`);
    if (!appTestMode) dialog.showErrorBox("Pegasus cannot use this profile", message);
    app.exit(1);
  }

  function exitAfterLostProfile(): void {
    const reason = "Another process took over this profile. Pegasus is closing without saving.";
    console.error(`[main] ${reason}`);
    logEvent("profile.lost", { l: "e", msg: reason });
    flushEventLogSync();
    killDescendants();
    app.exit(1);
  }

  return {
    async acquire(profileDir) {
      lock = await takeProfileLock(profileDir, refuseProfile, exitAfterLostProfile);
      return Boolean(lock);
    },
    hasLock: () => Boolean(lock),
    release: () => lock?.release(),
    releaseForQuit: (onDone) => {
      void Promise.resolve(lock?.release())
        .finally(() => {
          onDone();
          app.quit();
        })
        .catch((error: unknown) => {
          console.error("[main] Profile release failed during quit:", error);
        });
    },
  };
}

export const profileLock = createProfileLockLifecycle(
  resolveAppTestMode(process.env.PI_APP_TEST_MODE),
);

export async function takeProfileLock(
  profileDir: string,
  refuse: (message: string) => void,
  onLost: () => void,
): Promise<ProfileOwnerLock | undefined> {
  try {
    return await acquireProfileOwnerLock(profileDir, { onLost });
  } catch (error) {
    if (!(error instanceof ProfileLeasedError)) throw error;
    refuse(
      `Another process is using this profile. Close it and start Pegasus again.\n\n${error.message}`,
    );
    return undefined;
  }
}
