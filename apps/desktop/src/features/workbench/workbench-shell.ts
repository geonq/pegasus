import {
  decodeTaskWorkbenchTemplate,
  type TaskWorkbenchTemplate,
} from "../../../contracts/workbench";
import { initialWorkbenchView } from "./workbench-state";

/** The side panel's own state: open or closed and which tabs. The same for every chat in a window. */
export type WorkbenchShell = Pick<TaskWorkbenchTemplate, "visibility" | "tools" | "selection">;

const STORAGE_KEY = "pi-gui.workbench-shell";

export function shellOf(view: TaskWorkbenchTemplate): WorkbenchShell {
  return { visibility: view.visibility, tools: view.tools, selection: view.selection };
}

/** Per-chat content (files, review) keeps its own values; the shell comes from the window. */
export function withShell(
  view: TaskWorkbenchTemplate,
  shell: WorkbenchShell,
): TaskWorkbenchTemplate {
  return view.visibility === shell.visibility &&
    view.tools === shell.tools &&
    view.selection === shell.selection
    ? view
    : { ...view, ...shell };
}

export function loadWorkbenchShell(storage: Pick<Storage, "getItem"> | undefined): WorkbenchShell {
  const fallback = shellOf(initialWorkbenchView(""));
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const saved = JSON.parse(raw) as Record<string, unknown>;
    return shellOf(decodeTaskWorkbenchTemplate({ ...initialWorkbenchView("-"), ...saved }));
  } catch {
    return fallback;
  }
}

export function saveWorkbenchShell(
  storage: Pick<Storage, "setItem"> | undefined,
  shell: WorkbenchShell,
): void {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(shell));
  } catch {
    // why: storage may be full; the shell then lasts until the window closes.
  }
}
