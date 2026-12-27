import { useExitTransition } from "../ui/use-exit-transition";

// why: must match --panel-motion in floating-panels.css, or a panel unmounts mid-slide.
const PANEL_MOTION_MS = 200;

interface PanelMotionOptions {
  readonly sidePanelVisible: boolean;
  readonly sidePanelAvailable: boolean;
  readonly sidebarOpen: boolean;
  readonly ready: boolean;
}

export function usePanelMotion(options: PanelMotionOptions) {
  const { sidePanelVisible, sidePanelAvailable, sidebarOpen, ready } = options;
  const sidePanel = useExitTransition(sidePanelVisible, sidePanelAvailable, PANEL_MOTION_MS);
  const sidebar = useExitTransition(sidebarOpen, ready, PANEL_MOTION_MS);
  return {
    sidePanelMounted: sidePanel.mounted,
    sidebarMounted: sidebar.mounted,
    shellClassName: classNames(
      "shell",
      !sidebar.mounted && "shell--sidebar-collapsed",
      sidebar.phase !== "idle" && `shell--sidebar-${sidebar.phase}`,
    ),
    mainClassName: (otherPanelVisible: boolean, hasDiagnostics: boolean) =>
      classNames(
        "main",
        (sidePanel.mounted || otherPanelVisible) && "main--with-side-panel",
        sidePanel.phase !== "idle" && `main--panel-${sidePanel.phase}`,
        hasDiagnostics && "main--with-startup-diagnostics",
      ),
  };
}

function classNames(...names: readonly (string | false)[]): string {
  return names.filter(Boolean).join(" ");
}
