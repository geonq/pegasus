import { File, Paths } from "expo-file-system";

/**
 * The phone's saved snapshot (api/snapshot.ts) in the app's documents folder. expo-file-system
 * already ships inside Expo (no new native module). Errors are swallowed: a missing or broken
 * file only means a cold start waits for the PC, as before.
 */
const file = () => new File(Paths.document, "pegasus-snapshot.json");

export async function readSnapshotText(): Promise<string | null> {
  try {
    const f = file();
    return f.exists ? await f.text() : null;
  } catch {
    return null;
  }
}

export async function writeSnapshotText(text: string): Promise<void> {
  try {
    const f = file();
    if (!f.exists) f.create();
    await f.write(text);
  } catch {
    // Next save tries again.
  }
}

export function forgetSnapshot(): void {
  try {
    const f = file();
    if (f.exists) f.delete();
  } catch {
    // Nothing saved.
  }
}
