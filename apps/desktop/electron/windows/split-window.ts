import { BrowserWindow, View, WebContentsView, type Input, type WebContents } from "electron";
import type { DesktopAppViewState, WorkspaceSessionTarget } from "../../contracts/desktop-state";
import { hostWindow, PaneSurface, type AppSurface } from "./app-surface";
import {
  DIVIDER_PX,
  layoutPanes,
  neighbour,
  paneIds,
  ratioAt,
  removePane,
  setRatio,
  splitPane,
  type Direction,
  type Divider,
  type PaneId,
  type PaneNode,
  type Rect,
  type SplitAxis,
} from "./pane-layout";

/**
 * tmux-style panes in one window. An unsplit window shows the app in its own page, exactly as
 * before. The first split turns the window into a frame: Electron always stretches a window's own
 * page over the whole window, so that page stops showing the app (it keeps the window's dark or
 * light fill and the dividers under the panes), and every pane, the first one included, is a new
 * app page in a WebContentsView. The first pane opens on the chat the window showed.
 */
export interface SplitWindowHost {
  /** Builds an app page for a pane: the same preload, navigation guards and keys as a window. */
  createPaneView(host: BrowserWindow): WebContentsView;
  /** Starts the app in a new pane's page and registers it, opening the given view. */
  attachPane(surface: PaneSurface, view: DesktopAppViewState | undefined): void;
  viewFor(from: AppSurface, target?: WorkspaceSessionTarget): DesktopAppViewState | undefined;
  openWindow(): void;
  /** Saves the pane's composer draft and unregisters it; runs before its page is destroyed. */
  detachPane(surface: PaneSurface): Promise<void>;
  /** The window's own page leaves the app for `firstPane`: its draft and terminals move over. */
  retireWindowPage(window: BrowserWindow, firstPane: PaneSurface): Promise<void>;
  surfacesIn(window: BrowserWindow): readonly AppSurface[];
  /** The pane (or window page) that has the keyboard in this window. */
  focusedSurface(window: BrowserWindow): AppSurface | undefined;
}

/** Ctrl+Shift+B (Cmd+Shift+B on macOS), then a tmux key. Ctrl+B alone toggles the sidebar. */
export function isPanePrefix(input: Input, platform: NodeJS.Platform): boolean {
  const modifier = platform === "darwin" ? input.meta : input.control;
  return (
    input.type === "keyDown" &&
    modifier &&
    input.shift &&
    !input.alt &&
    (input.code === "KeyB" || input.key.toLowerCase() === "b")
  );
}

export type PaneCommand =
  | { readonly type: "split"; readonly axis: SplitAxis }
  | { readonly type: "focus"; readonly direction: Direction }
  | { readonly type: "close" }
  | { readonly type: "zoom" }
  | { readonly type: "next" };

/** The key after the prefix, as in tmux: % and " split, arrows move, o cycles, x closes, z zooms. */
export function paneCommandFor(input: Input): PaneCommand | undefined {
  if (input.type !== "keyDown" || input.control || input.meta || input.alt) return undefined;
  switch (input.key) {
    case "%":
      return { type: "split", axis: "row" };
    case '"':
      return { type: "split", axis: "column" };
    case "ArrowLeft":
      return { type: "focus", direction: "left" };
    case "ArrowRight":
      return { type: "focus", direction: "right" };
    case "ArrowUp":
      return { type: "focus", direction: "up" };
    case "ArrowDown":
      return { type: "focus", direction: "down" };
    case "o":
      return { type: "next" };
    case "x":
      return { type: "close" };
    case "z":
      return { type: "zoom" };
    default:
      return undefined;
  }
}

/** View menu entries; the labels name the tmux keys, since a prefix chord can't be an accelerator. */
export function paneMenuItems(
  run: (command: PaneCommand) => void,
  platform: NodeJS.Platform,
): Electron.MenuItemConstructorOptions[] {
  const prefix = platform === "darwin" ? "Cmd+Shift+B" : "Ctrl+Shift+B";
  const item = (label: string, keys: string, command: PaneCommand) => ({
    label: `${label}    ${prefix} ${keys}`,
    click: () => run(command),
  });
  return [
    item("Split pane right", "%", { type: "split", axis: "row" }),
    item("Split pane down", '"', { type: "split", axis: "column" }),
    item("Next pane", "O", { type: "next" }),
    item("Zoom pane", "Z", { type: "zoom" }),
    item("Close pane", "X", { type: "close" }),
  ];
}

interface SplitState {
  tree: PaneNode;
  readonly panes: Map<PaneId, PaneSurface>;
  zoomed?: PaneId;
  dividers: Divider[];
  drag?: Divider;
}

export class SplitWindows {
  private readonly splits = new Map<BrowserWindow, SplitState>();
  private nextPaneId = 1;

  constructor(private readonly host: SplitWindowHost) {}

  isSplit(window: BrowserWindow): boolean {
    return this.splits.has(window);
  }

  open(from: AppSurface | null, target?: WorkspaceSessionTarget): void {
    if (!from) {
      this.host.openWindow();
      return;
    }
    const window = hostWindow(from);
    const { width, height } = this.rectOf(window, from);
    this.split(window, from, width >= height ? "row" : "column", target);
  }

  closeSurface(surface: AppSurface): void {
    if (!(surface instanceof PaneSurface)) return;
    this.close(surface).catch((error: unknown) => console.error("[split] close failed", error));
  }

  runIn(page: WebContents, command: PaneCommand): boolean {
    const window = BrowserWindow.fromWebContents(page);
    if (!window) return false;
    // The pane the key was pressed in, which focus tracking can lag behind.
    const surface = this.host.surfacesIn(window).find((entry) => entry.webContents === page);
    return Boolean(surface && this.run(window, command, surface));
  }

  /** Runs a pane command for the window that has the keyboard; false when nothing applies. */
  run(
    window: BrowserWindow,
    command: PaneCommand,
    focused = this.host.focusedSurface(window),
  ): boolean {
    if (!focused) return false;
    switch (command.type) {
      case "split":
        this.split(window, focused, command.axis);
        return true;
      case "close":
        if (!(focused instanceof PaneSurface)) return false;
        this.closeSurface(focused);
        return true;
      default:
        return focused instanceof PaneSurface ? this.move(focused, command) : false;
    }
  }

  split(
    window: BrowserWindow,
    from: AppSurface,
    axis: SplitAxis,
    chat?: WorkspaceSessionTarget,
  ): PaneSurface {
    const view = this.host.viewFor(from, chat);
    let state = this.splits.get(window);
    if (!state) {
      // The first pane takes over from the window's own page, on the same chat. The root view
      // comes first, so every pane is its child and not the page's.
      this.wrapContentView(window);
      const first = this.addPane(window, this.host.viewFor(from));
      const firstId = this.nextPaneId++;
      state = {
        tree: { kind: "pane", id: firstId },
        panes: new Map([[firstId, first]]),
        dividers: [],
      };
      this.splits.set(window, state);
      this.host
        .retireWindowPage(window, first)
        .catch((error: unknown) => console.error("[split] retire page failed", error));
      from = first;
    }
    const target = this.idOf(state, from);
    const pane = this.addPane(window, { ...view, sidebarCollapsed: true });
    const id = this.nextPaneId++;
    state.panes.set(id, pane);
    state.tree = splitPane(state.tree, target ?? paneIds(state.tree)[0]!, axis, id);
    state.zoomed = undefined;
    this.layout(window);
    pane.webContents.focus();
    return pane;
  }

  async close(pane: PaneSurface): Promise<void> {
    const window = pane.host;
    const state = this.splits.get(window);
    const id = state ? this.idOf(state, pane) : undefined;
    if (!state || id === undefined) return;
    const rects = layoutPanes(state.tree, this.area(window)).panes;
    const next =
      neighbour(rects, id, "left") ??
      neighbour(rects, id, "up") ??
      neighbour(rects, id, "right") ??
      neighbour(rects, id, "down");
    await this.host.detachPane(pane);
    state.panes.delete(id);
    const tree = removePane(state.tree, id);
    if (!window.isDestroyed()) window.contentView.removeChildView(pane.view);
    if (!pane.webContents.isDestroyed()) pane.webContents.close();
    if (!tree) {
      // The last pane closed the window, like tmux's last pane ends the session.
      this.splits.delete(window);
      if (!window.isDestroyed()) window.close();
      return;
    }
    state.tree = tree;
    if (state.zoomed === id) state.zoomed = undefined;
    this.layout(window);
    const focusId = next !== undefined && state.panes.has(next) ? next : paneIds(tree)[0];
    if (focusId !== undefined) state.panes.get(focusId)?.webContents.focus();
  }

  /** The panes a window shows, in layout order (empty when the window is not split). */
  panesOf(window: BrowserWindow): readonly PaneSurface[] {
    const state = this.splits.get(window);
    return state ? paneIds(state.tree).flatMap((id) => state.panes.get(id) ?? []) : [];
  }

  /** Splits the window's page leaves behind; drops them when the window closes. */
  forget(window: BrowserWindow): readonly PaneSurface[] {
    const panes = this.panesOf(window);
    this.splits.delete(window);
    return panes;
  }

  private move(pane: PaneSurface, command: PaneCommand): boolean {
    const window = pane.host;
    const state = this.splits.get(window);
    const id = state ? this.idOf(state, pane) : undefined;
    if (!state || id === undefined) return false;
    if (command.type === "zoom") {
      state.zoomed = state.zoomed === id ? undefined : id;
      this.layout(window);
      pane.webContents.focus();
      return true;
    }
    const ids = paneIds(state.tree);
    const target =
      command.type === "next"
        ? ids[(ids.indexOf(id) + 1) % ids.length]
        : command.type === "focus"
          ? neighbour(layoutPanes(state.tree, this.area(window)).panes, id, command.direction)
          : undefined;
    if (target === undefined || target === id) return false;
    // Moving out of a zoomed pane shows all panes again, as in tmux.
    if (state.zoomed !== undefined) {
      state.zoomed = undefined;
      this.layout(window);
    }
    state.panes.get(target)?.webContents.focus();
    return true;
  }

  private addPane(window: BrowserWindow, sourceView?: DesktopAppViewState): PaneSurface {
    const view = this.host.createPaneView(window);
    const surface = new PaneSurface(view, window);
    this.root(window)?.addChildView(view);
    view.webContents.on("focus", () => this.markPanes(window));
    view.webContents.on("did-finish-load", () => this.markPanes(window));
    this.host.attachPane(surface, sourceView);
    return surface;
  }

  /** Puts a plain root view over the window's page so panes can sit on top of it. */
  private wrapContentView(window: BrowserWindow): void {
    const page = window.contentView;
    const root = new View();
    window.setContentView(root);
    root.addChildView(page);
    const relayout = () => this.layout(window);
    window.on("resize", relayout);
    window.once("closed", () => window.off("resize", relayout));
    this.trackDividerDrags(window, window.webContents);
  }

  private root(window: BrowserWindow): View | undefined {
    return window.isDestroyed() ? undefined : window.contentView;
  }

  private area(window: BrowserWindow): Rect {
    const [width = 0, height = 0] = window.getContentSize();
    return { x: 0, y: 0, width, height };
  }

  private layout(window: BrowserWindow): void {
    const state = this.splits.get(window);
    if (!state || window.isDestroyed()) return;
    const area = this.area(window);
    // The window's own page fills the window behind the panes; the gaps between panes show it.
    window.contentView.children[0]?.setBounds(area);
    const zoomed = state.zoomed !== undefined ? state.panes.get(state.zoomed) : undefined;
    const { panes, dividers } = layoutPanes(state.tree, area);
    state.dividers = zoomed ? [] : dividers;
    for (const [id, pane] of state.panes) {
      const rect = zoomed ? (pane === zoomed ? area : undefined) : panes.get(id);
      pane.view.setVisible(Boolean(rect));
      if (rect) pane.view.setBounds(rect);
    }
    this.markPanes(window);
  }

  private rectOf(window: BrowserWindow, surface: AppSurface): Rect {
    const area = this.area(window);
    const state = this.splits.get(window);
    const id = state ? this.idOf(state, surface) : undefined;
    return (state && id !== undefined && layoutPanes(state.tree, area).panes.get(id)) || area;
  }

  private ownsCorner(window: BrowserWindow, pane: PaneSurface): boolean {
    const state = this.splits.get(window);
    if (state?.zoomed !== undefined) return state.panes.get(state.zoomed) === pane;
    const rect = this.rectOf(window, pane);
    return rect.y === 0 && rect.x + rect.width === this.area(window).width;
  }

  /** Tells each pane whether it has the keyboard and whether it holds the window's own buttons. */
  private markPanes(window: BrowserWindow): void {
    if (window.isDestroyed()) return;
    const panes = this.panesOf(window);
    const focused = panes.find((pane) => pane.webContents.isFocused()) ?? panes[0];
    for (const pane of panes) {
      if (!pane.webContents.isDestroyed()) {
        const marks =
          panes.length > 1
            ? {
                pane: pane === focused ? "focused" : "idle",
                paneCorner: String(this.ownsCorner(window, pane)),
              }
            : {};
        void pane.webContents
          .executeJavaScript(
            `{ const { dataset } = document.documentElement; delete dataset.pane; delete dataset.paneCorner; Object.assign(dataset, ${JSON.stringify(marks)}); }`,
          )
          .catch(() => undefined);
      }
    }
  }

  /**
   * The dividers are gaps between the panes, where the window's own page shows; dragging there
   * resizes the split. The page gets the pointer only inside those gaps.
   */
  private trackDividerDrags(window: BrowserWindow, page: WebContents): void {
    page.on("before-mouse-event", (_event, mouse) => {
      const state = this.splits.get(window);
      if (!state) return;
      if (mouse.type === "mouseDown") {
        state.drag = state.dividers.find((divider) => contains(divider.rect, mouse.x, mouse.y));
      } else if (mouse.type === "mouseMove" && state.drag) {
        state.tree = setRatio(state.tree, state.drag.path, ratioAt(state.drag, mouse.x, mouse.y));
        const moved = layoutPanes(state.tree, this.area(window)).dividers.find(
          (divider) => divider.path === state.drag?.path,
        );
        state.drag = moved;
        this.layout(window);
      } else if (mouse.type === "mouseUp") {
        state.drag = undefined;
      }
    });
  }

  private idOf(state: SplitState, surface: AppSurface): PaneId | undefined {
    for (const [id, pane] of state.panes) if (pane === surface) return id;
    return undefined;
  }
}

function contains(rect: Rect, x: number, y: number): boolean {
  // A little slack around the 4 px gap makes it easy to grab.
  const slack = DIVIDER_PX;
  return (
    x >= rect.x - slack &&
    x <= rect.x + rect.width + slack &&
    y >= rect.y - slack &&
    y <= rect.y + rect.height + slack
  );
}
