import { useEffect, useState } from "react";
import type { WorkspaceSessionTarget } from "../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../contracts/ipc";
import {
  WindowCloseIcon,
  WindowMaximizeIcon,
  WindowMinimizeIcon,
  WindowRestoreIcon,
} from "../../ui/icons";

function ClosePaneIcon() {
  return (
    <svg aria-hidden="true" fill="none" viewBox="0 0 20 20">
      <rect
        x="3.2"
        y="3.6"
        width="13.6"
        height="12.8"
        rx="2"
        stroke="currentColor"
        strokeWidth="1.35"
      />
      <path
        d="M8.1 8.1l3.8 3.8M11.9 8.1l-3.8 3.8"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.35"
      />
    </svg>
  );
}

export function openNewWindow(api: PiDesktopApi, target?: WorkspaceSessionTarget): void {
  api.openNewWindow(target).catch((error: unknown) => {
    console.error("[renderer] openNewWindow failed", error);
  });
}

/** Minimize, maximize/restore and close for the frameless Windows window, at its top-right corner. */
export function WindowControls({ api }: { readonly api: PiDesktopApi }) {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    let live = true;
    api
      .isWindowMaximized()
      .then((next) => live && setMaximized(next))
      .catch(() => undefined);
    const stop = api.onWindowMaximizedChanged(setMaximized);
    return () => {
      live = false;
      stop();
    };
  }, [api]);

  const closePane = {
    id: "close-pane",
    label: "Close pane",
    icon: <ClosePaneIcon />,
    run: api.closePane,
  };
  const caption = [
    { id: "minimize", label: "Minimize", icon: <WindowMinimizeIcon />, run: api.minimizeWindow },
    {
      id: "maximize",
      label: maximized ? "Restore" : "Maximize",
      icon: maximized ? <WindowRestoreIcon /> : <WindowMaximizeIcon />,
      run: api.toggleWindowMaximize,
    },
    { id: "close", label: "Close", icon: <WindowCloseIcon />, run: api.closeWindow },
  ];
  const buttons = api.platform === "win32" ? [closePane, ...caption] : [closePane];

  return (
    <div className="window-controls" data-testid="window-controls">
      {buttons.map((button) => (
        <span
          className={`shortcut-tooltip-wrap window-controls__wrap window-controls__wrap--${button === closePane ? "pane" : "caption"}`}
          key={button.id}
        >
          <button
            aria-label={button.label}
            className={`window-controls__button window-controls__button--${button.id}`}
            data-testid={`window-${button.id}`}
            type="button"
            onClick={() => {
              button
                .run()
                .catch((error: unknown) => console.error(`[renderer] window ${button.id}`, error));
            }}
          >
            {button.icon}
          </button>
          <span className="shortcut-tooltip window-controls__tooltip" role="tooltip">
            {button.label}
          </span>
        </span>
      ))}
    </div>
  );
}
