import type { WorkspaceRecord, WorktreeRecord } from "../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../contracts/ipc";
import { FloatingMenu } from "../../ui/floating-menu";
import type { WorkspaceMenuState } from "./hooks/use-workspace-menu";

export function WorkspaceFolderMenu({
  workspace,
  linkedWorktree,
  wsMenu,
  api,
}: {
  readonly workspace: WorkspaceRecord;
  readonly linkedWorktree: WorktreeRecord | undefined;
  readonly wsMenu: WorkspaceMenuState;
  readonly api: PiDesktopApi;
}) {
  return (
    <FloatingMenu anchor={wsMenu.workspaceMenuButtonRef} wrapRef={wsMenu.workspaceMenuRef}>
      <div aria-label={`${workspace.name} actions`} className="workspace-menu" role="menu">
        <button
          className="workspace-menu__item"
          role="menuitem"
          type="button"
          onClick={(event) =>
            wsMenu.runWorkspaceMenuAction(event, () => wsMenu.selectWorkspace(workspace.id))
          }
        >
          Select folder
        </button>
        <button
          className="workspace-menu__item"
          role="menuitem"
          type="button"
          onClick={(event) =>
            wsMenu.runWorkspaceMenuAction(event, () => {
              void api.openWorkspaceInFinder(workspace.id).catch((error: unknown) => {
                console.error("[renderer] openWorkspaceInFinder failed", error);
              });
            })
          }
        >
          Open folder
        </button>
        {linkedWorktree ? (
          <button
            className="workspace-menu__item workspace-menu__item--danger"
            role="menuitem"
            type="button"
            onClick={(event) =>
              wsMenu.runWorkspaceMenuAction(event, () =>
                wsMenu.removeWorktree(
                  linkedWorktree.rootWorkspaceId || workspace.id,
                  linkedWorktree,
                ),
              )
            }
          >
            Remove worktree
          </button>
        ) : (
          <button
            className="workspace-menu__item"
            role="menuitem"
            type="button"
            onClick={(event) =>
              wsMenu.runWorkspaceMenuAction(event, () => wsMenu.createWorktree(workspace.id))
            }
          >
            Create permanent worktree
          </button>
        )}
        <button
          className="workspace-menu__item"
          role="menuitem"
          type="button"
          onClick={(event) =>
            wsMenu.runWorkspaceMenuAction(event, () => wsMenu.startRename(workspace))
          }
        >
          Edit name and description
        </button>
        <button
          className="workspace-menu__item workspace-menu__item--danger"
          role="menuitem"
          type="button"
          onClick={(event) =>
            wsMenu.runWorkspaceMenuAction(event, () => wsMenu.removeWorkspace(workspace))
          }
        >
          Remove
        </button>
      </div>
    </FloatingMenu>
  );
}
