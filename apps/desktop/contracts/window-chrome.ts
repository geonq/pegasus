import type { WorkspaceSessionTarget } from "./desktop-state";

/** Windows draws its own caption buttons in the app header; these forward to the window. */
export interface WindowChromeApi {
  toggleWindowMaximize(): Promise<void>;
  minimizeWindow(): Promise<void>;
  closeWindow(): Promise<void>;
  /** Opens another app window showing this one's view, or the given chat. */
  openNewWindow(target?: WorkspaceSessionTarget): Promise<void>;
  isWindowMaximized(): Promise<boolean>;
  onWindowMaximizedChanged(listener: (maximized: boolean) => void): () => void;
}

export const openNewWindowIpc = "pi-gui:open-new-window";
