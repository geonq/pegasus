import type { WorkspaceSessionTarget } from "./desktop-state";

export interface WindowChromeApi {
  toggleWindowMaximize(): Promise<void>;
  minimizeWindow(): Promise<void>;
  closeWindow(): Promise<void>;
  openNewWindow(target?: WorkspaceSessionTarget): Promise<void>;
  closePane(): Promise<void>;
  isWindowMaximized(): Promise<boolean>;
  onWindowMaximizedChanged(listener: (maximized: boolean) => void): () => void;
  onWindowActiveChanged(listener: (active: boolean) => void): () => void;
}

export const openNewWindowIpc = "pi-gui:open-new-window";
export const closePaneIpc = "pi-gui:close-pane";
export const windowActiveChangedIpc = "pi-gui:window-active-changed";
