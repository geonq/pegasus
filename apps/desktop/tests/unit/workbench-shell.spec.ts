import { expect, test } from "@playwright/test";
import { openFile } from "../../src/features/workbench/file-workbench-state";
import {
  loadWorkbenchShell,
  saveWorkbenchShell,
  shellOf,
  withShell,
} from "../../src/features/workbench/workbench-shell";
import {
  initialWorkbenchView,
  reduceWorkbench,
} from "../../src/features/workbench/workbench-state";

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

test("switching chats keeps the panel's visibility and tab; files stay per chat", () => {
  const chatA = reduceWorkbench(initialWorkbenchView("a"), {
    type: "open-tool",
    tool: { kind: "changes" },
  });
  const chatAWithFile = {
    ...chatA,
    files: { workspaceId: "a", tabs: openFile(chatA.files.tabs, "a.ts") },
  };
  const shell = shellOf(chatAWithFile);
  expect(shell).toMatchObject({
    visibility: "visible",
    selection: { kind: "tool", toolId: "changes" },
  });

  const chatB = withShell(initialWorkbenchView("b"), shell);
  expect(chatB.visibility).toBe("visible");
  expect(chatB.selection).toEqual({ kind: "tool", toolId: "changes" });
  expect(chatB.files.tabs.tabs).toEqual([]);
  expect(withShell(chatAWithFile, shell)).toBe(chatAWithFile);
  expect(withShell(chatAWithFile, shell).files.tabs.tabs).toEqual(["a.ts"]);
});

test("the shell survives a restart through storage and ignores bad data", () => {
  const storage = memoryStorage();
  const open = reduceWorkbench(initialWorkbenchView("a"), {
    type: "open-tool",
    tool: { kind: "files" },
  });
  saveWorkbenchShell(storage, shellOf(open));
  expect(loadWorkbenchShell(storage)).toEqual(shellOf(open));

  storage.setItem("pi-gui.workbench-shell", "{not json");
  expect(loadWorkbenchShell(storage).visibility).toBe("hidden");
  expect(loadWorkbenchShell(undefined).visibility).toBe("hidden");
});
