import type { PiDesktopApi } from "../../../contracts/ipc";
import { NewWindowIcon, PlusIcon } from "../../ui/icons";
import { newWindowShortcut } from "../command-palette/palette-actions";
import { openNewWindow } from "../window-controls/window-controls";

interface SidebarNewRowProps {
  readonly api: PiDesktopApi;
  readonly canStartChat: boolean;
  readonly onNewThread: () => void;
}

/** New chat, with New window beside it: Windows has no File menu to offer it. */
export function SidebarNewRow({ api, canStartChat, onNewThread }: SidebarNewRowProps) {
  return (
    <div className="sidebar__new-row">
      <button className="sidebar__new" type="button" disabled={!canStartChat} onClick={onNewThread}>
        <PlusIcon />
        <span>New chat</span>
      </button>
      <div className="shortcut-tooltip-wrap topbar__tooltip-wrap">
        <button
          aria-label="New window"
          className="icon-button sidebar__new-window"
          data-testid="sidebar-new-window"
          type="button"
          onClick={() => openNewWindow(api)}
        >
          <NewWindowIcon />
        </button>
        <span className="shortcut-tooltip topbar__tooltip" role="tooltip">
          <span>New window</span>
          <kbd>{newWindowShortcut(api.platform)}</kbd>
        </span>
      </div>
    </div>
  );
}
