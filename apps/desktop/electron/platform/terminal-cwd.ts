import { statSync } from "node:fs";
import { win32 } from "node:path";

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

export function changeDirectoryLine(shellPath: string, directory: string): string | undefined {
  const shell = win32
    .basename(shellPath)
    .toLowerCase()
    .replace(/\.exe$/, "");
  if (shell === "cmd") return `cd /d "${directory}"`;
  if (shell === "powershell" || shell === "pwsh") {
    return `Set-Location -LiteralPath '${directory.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
  }
  if (shell === "bash" || shell === "sh" || shell === "zsh") {
    return `cd '${directory.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;
  }
  return undefined;
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
