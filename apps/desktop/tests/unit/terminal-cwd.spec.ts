import { expect, test } from "@playwright/test";
import { defaultTerminalCwd } from "../../electron/platform/terminal-cwd";

test("Windows terminals start in D:\\Pi when it exists", () => {
  expect(defaultTerminalCwd("C:\\proj", "win32", (p) => p === "D:\\Pi")).toBe("D:\\Pi");
});

test("a missing D:\\Pi or another platform keeps the workspace root", () => {
  expect(defaultTerminalCwd("C:\\proj", "win32", () => false)).toBe("C:\\proj");
  expect(defaultTerminalCwd("/Users/me/proj", "darwin", () => true)).toBe("/Users/me/proj");
});
