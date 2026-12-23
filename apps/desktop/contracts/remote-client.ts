import type { DesktopAppState, WorkspaceSessionTarget } from "./desktop-state";
import type { WorkspaceFolderAdapters } from "./workspace-folders";

export interface RemoteClientApi {
  readonly backend?: "windows";
  readonly workspaceFolders?: WorkspaceFolderAdapters;
  openChatNow?(target: WorkspaceSessionTarget): Partial<DesktopAppState> | undefined;
}
