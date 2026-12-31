import {
  acquireProfileOwnerLock,
  ProfileLeasedError,
  type ProfileOwnerLock,
} from "@pi-gui/pi-sdk-driver";

export async function takeProfileLock(
  profileDir: string,
  refuse: (message: string) => void,
): Promise<ProfileOwnerLock | undefined> {
  try {
    return await acquireProfileOwnerLock(profileDir, {
      onLost: () =>
        refuse("Another process took over this profile. Pegasus is closing without saving."),
    });
  } catch (error) {
    if (!(error instanceof ProfileLeasedError)) throw error;
    refuse(
      `Another process is using this profile. Close it and start Pegasus again.\n\n${error.message}`,
    );
    return undefined;
  }
}
