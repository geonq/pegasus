import type { WebContents } from "electron";
import {
  desktopCommands,
  desktopIpc,
  getDesktopCommandFromShortcut,
  getSidePanelTabCommand,
  isCloseFocusedSurfaceShortcut,
  isSinglePressCommand,
  platformShortcutModifier,
} from "../../contracts/ipc";
import type { ClipboardImageRead } from "../../contracts/composer-attachments";
import { isPanePrefix, paneCommandFor, type PaneCommand } from "./split-window";

export interface AppPageKeyHost {
  readonly terminalFocusedIds: ReadonlySet<number>;
  readonly sidePanelFocusedIds: ReadonlySet<number>;
  /** Marks a close chord the page handles itself, so the window's close ignores it. */
  readonly closeFocusedSurface: (contents: WebContents) => void;
  readonly newWindow: (contents: WebContents) => void;
  readonly openFolder: (contents: WebContents) => void;
  readonly readClipboardImage: () => ClipboardImageRead;
  /** Runs a pane command for the window this page is in; false when it does not apply. */
  readonly runPaneCommand: (contents: WebContents, command: PaneCommand) => boolean;
}

/**
 * Keys main handles before an app page sees them, for a window's own page and for each pane: app
 * shortcuts, the terminal's rules, and the tmux-style pane prefix (Ctrl+Shift+B, then a key).
 */
export function handleAppPageKeys(contents: WebContents, host: AppPageKeyHost): void {
  let panePrefixAt = 0;
  contents.on("before-input-event", (event, input) => {
    // A launch frame has no app content or window owner yet.
    if (input.type !== "keyDown" || !contents.getURL()) {
      return;
    }

    if (isPanePrefix(input, process.platform)) {
      event.preventDefault();
      panePrefixAt = Date.now();
      return;
    }
    if (panePrefixAt) {
      // Modifier presses between the prefix and its key (Shift for % or ") keep the prefix.
      if (["Shift", "Control", "Meta", "Alt"].includes(input.key)) return;
      const armed = Date.now() - panePrefixAt < 2_000;
      panePrefixAt = 0;
      const paneCommand = armed ? paneCommandFor(input) : undefined;
      if (paneCommand) {
        event.preventDefault();
        host.runPaneCommand(contents, paneCommand);
        return;
      }
    }

    // Side panel tab chords act from the terminal and extension views too. The
    // key is not consumed: that would also swallow the modifier's keyup, leaving
    // the tab hints up, and on Windows and Linux it would let the Alt release
    // open the hidden menu bar. The page takes no default action for these keys,
    // and the renderer's own handling of the same keydown is idempotent.
    const sidePanelTabCommand = getSidePanelTabCommand(process.platform, input);
    if (sidePanelTabCommand) {
      if (!input.isAutoRepeat) contents.send(desktopIpc.appCommand, sidePanelTabCommand);
      return;
    }

    const lowerKey = input.key.toLowerCase();
    const platformModifier = platformShortcutModifier(process.platform, input);
    const command = getDesktopCommandFromShortcut({
      modifier: platformModifier,
      alt: input.alt,
      shift: input.shift,
      key: input.key,
      code: input.code,
    });
    const terminalFocused = host.terminalFocusedIds.has(contents.id);
    const closeChord = isCloseFocusedSurfaceShortcut({
      meta: input.meta,
      control: input.control,
      alt: input.alt,
      shift: input.shift,
      key: input.key,
      code: input.code,
      platform: process.platform,
    });
    const closeFocusedSurface =
      closeChord && (terminalFocused || host.sidePanelFocusedIds.has(contents.id));
    if (terminalFocused) {
      // Control chords belong to the shell, so only macOS Command chords open
      // a palette or act on the thread from the terminal.
      if (process.platform === "darwin" && isSinglePressCommand(command)) {
        event.preventDefault();
        if (!input.isAutoRepeat) contents.send(desktopIpc.appCommand, command);
      } else if (command === desktopCommands.toggleSidePanel) {
        event.preventDefault();
        contents.send(desktopIpc.appCommand, command);
      } else if (closeFocusedSurface) {
        event.preventDefault();
        host.closeFocusedSurface(contents);
      }
      return;
    }
    if (closeFocusedSurface) {
      event.preventDefault();
      host.closeFocusedSurface(contents);
      return;
    }
    if (closeChord && (input.isAutoRepeat || host.runPaneCommand(contents, { type: "close" }))) {
      event.preventDefault();
      return;
    }
    if (platformModifier && input.shift && lowerKey === "n") {
      event.preventDefault();
      host.newWindow(contents);
      return;
    }

    if (platformModifier && !input.shift && lowerKey === "o") {
      event.preventDefault();
      host.openFolder(contents);
      return;
    }

    if (platformModifier && !input.shift && lowerKey === "v") {
      const clipboardImage = host.readClipboardImage();
      if (clipboardImage.ok || clipboardImage.message) {
        event.preventDefault();
        contents.send(desktopIpc.clipboardImagePasted, clipboardImage);
        return;
      }
    }

    if (command) {
      event.preventDefault();
      // Holding a palette chord would open and close it at the repeat rate.
      if (isSinglePressCommand(command) && input.isAutoRepeat) {
        return;
      }
      contents.send(desktopIpc.appCommand, command);
    }
  });
}
