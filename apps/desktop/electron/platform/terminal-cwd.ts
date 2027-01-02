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

type ShellKind = "cmd" | "powershell" | "posix";

function shellKind(shellPath: string): ShellKind | undefined {
  const shell = win32
    .basename(shellPath)
    .toLowerCase()
    .replace(/\.exe$/, "");
  if (shell === "cmd") return "cmd";
  if (shell === "powershell" || shell === "pwsh") return "powershell";
  if (shell === "bash" || shell === "sh" || shell === "zsh" || shell === "dash") return "posix";
  return undefined;
}

const POWERSHELL_QUOTES = /['\u2018-\u201b]/g;

function powershellLiteral(value: string): string {
  return value.replace(POWERSHELL_QUOTES, "$&$&");
}

function posixSingleQuoted(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function posixPath(directory: string): string {
  return directory.replaceAll("\\", "/");
}

const ERASE_LINE = "\x08".repeat(256);
export const PROMPT_CLEAR_KEY: Readonly<Record<ShellKind, string>> = {
  cmd: ERASE_LINE,
  powershell: ERASE_LINE,
  posix: "\x15",
};

export const QUICK_COMMAND_UNAVAILABLE =
  "Pegasus: could not switch to the project folder; the quick command was not run.";

export function changeDirectoryLine(shellPath: string, directory: string): string | undefined {
  const kind = shellKind(shellPath);
  if (!kind) return undefined;
  if (kind === "cmd") return `cd /d "${directory}"`;
  if (kind === "powershell") {
    return `Set-Location -LiteralPath '${powershellLiteral(directory)}'`;
  }
  return `cd ${posixSingleQuoted(posixPath(directory))}`;
}

export function quickCommandInput(
  shellPath: string,
  directory: string,
  command: string,
): string | undefined {
  const kind = shellKind(shellPath);
  if (!kind) return undefined;
  const clear = PROMPT_CLEAR_KEY[kind];
  if (kind === "cmd") {
    const cd = `cd /d "${directory}"`;
    return `${clear}(${cd} || (echo ${QUICK_COMMAND_UNAVAILABLE} & cmd /c exit 1)) && (${command})\r`;
  }
  if (kind === "powershell") {
    const cd = `Set-Location -LiteralPath '${powershellLiteral(directory)}' -ErrorAction SilentlyContinue`;
    const unavailable = QUICK_COMMAND_UNAVAILABLE.replaceAll("'", "''");
    return `${clear}${cd}; if ($?) { ${command} } else { Write-Host '${unavailable}' }\r`;
  }
  const cd = `cd ${posixSingleQuoted(posixPath(directory))}`;
  return `${clear}if ${cd}; then eval ${posixSingleQuoted(command)}; else echo ${posixSingleQuoted(QUICK_COMMAND_UNAVAILABLE)}; fi\r`;
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
