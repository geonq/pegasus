import { expect, test } from "@playwright/test";
import { changeDirectoryLine, defaultTerminalCwd } from "../../electron/platform/terminal-cwd";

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
  expect(changeDirectoryLine("C:\\tools\\nu.exe", dir)).toBeUndefined();
});
