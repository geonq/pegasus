import { expect, test } from "@playwright/test";
import {
  changeDirectoryLine,
  defaultTerminalCwd,
  PROMPT_CLEAR_KEY,
  QUICK_COMMAND_UNAVAILABLE,
  quickCommandInput,
} from "../../electron/platform/terminal-cwd";

test("Windows terminals start in D:\\Pi when it exists", () => {
  expect(defaultTerminalCwd("C:\\proj", "win32", (p) => p === "D:\\Pi")).toBe("D:\\Pi");
});

test("a missing D:\\Pi or another platform keeps the workspace root", () => {
  expect(defaultTerminalCwd("C:\\proj", "win32", () => false)).toBe("C:\\proj");
  expect(defaultTerminalCwd("/Users/me/proj", "darwin", () => true)).toBe("/Users/me/proj");
});

test("quick commands change folder in each shell's own syntax", () => {
  const dir = "D:\\it's & co";
  expect(changeDirectoryLine("C:\\WINDOWS\\system32\\cmd.exe", dir)).toBe(`cd /d "${dir}"`);
  expect(changeDirectoryLine("pwsh.exe", dir)).toBe("Set-Location -LiteralPath 'D:\\it''s & co'");
  expect(changeDirectoryLine("C:\\Git\\bin\\bash.exe", dir)).toBe("cd 'D:/it'\\''s & co'");
  expect(changeDirectoryLine("C:\\Git\\usr\\bin\\dash.exe", dir)).toBe("cd 'D:/it'\\''s & co'");
  expect(changeDirectoryLine("C:\\tools\\nu.exe", dir)).toBeUndefined();
});

test("quick commands clear the prompt and run only if changing folder succeeds", () => {
  const dir = "D:\\it's & co";
  const command = "echo 'hi'";

  const eraseLine = "\x08".repeat(256);
  expect(PROMPT_CLEAR_KEY).toEqual({ cmd: eraseLine, powershell: eraseLine, posix: "\x15" });
  expect(PROMPT_CLEAR_KEY.cmd).not.toContain("\x03");
  expect(PROMPT_CLEAR_KEY.powershell).not.toContain("\x03");
  expect(quickCommandInput("cmd.exe", dir, command)).toBe(
    `${eraseLine}(cd /d "${dir}" || (echo ${QUICK_COMMAND_UNAVAILABLE} & cmd /c exit 1)) && (${command})\r`,
  );
  expect(quickCommandInput("pwsh.exe", dir, command)).toBe(
    `${eraseLine}Set-Location -LiteralPath 'D:\\it''s & co' -ErrorAction SilentlyContinue; if ($?) { ${command} } else { Write-Host '${QUICK_COMMAND_UNAVAILABLE}' }\r`,
  );
  expect(quickCommandInput("C:\\Git\\usr\\bin\\dash.exe", dir, command)).toBe(
    `\x15if cd 'D:/it'\\''s & co'; then eval 'echo '\\''hi'\\'''; else echo '${QUICK_COMMAND_UNAVAILABLE}'; fi\r`,
  );
  expect(quickCommandInput("C:\\tools\\nu.exe", dir, command)).toBeUndefined();
});
