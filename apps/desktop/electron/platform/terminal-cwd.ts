import { statSync } from "node:fs";

/** Windows terminals open in the owner's Pi folder; other platforms keep the workspace root. */
export const WINDOWS_TERMINAL_HOME = "D:\\Pi";

export function defaultTerminalCwd(
  workspaceRoot: string,
  platform: NodeJS.Platform = process.platform,
  isDirectory: (path: string) => boolean = isExistingDirectory,
): string {
  return platform === "win32" && isDirectory(WINDOWS_TERMINAL_HOME)
    ? WINDOWS_TERMINAL_HOME
    : workspaceRoot;
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
