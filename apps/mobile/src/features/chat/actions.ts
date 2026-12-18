import { useMemo } from "react";
import { usePegasusStore } from "../../state/PegasusProvider";
import type { FileAttachment } from "./file-upload";
import type { ImageAttachment, SessionPermission, UiAnswer } from "./wire";

/**
 * Chat calls the store does not wrap, each one a method of the PC's remote API
 * (apps/desktop/electron/remote/remote-desktop-policy.ts validates the same arguments).
 * The new state arrives over the event stream; nothing here is applied optimistically.
 */
export interface ChatActions {
  readonly target: { readonly workspaceId: string; readonly sessionId: string };
  /**
   * Sends to the chat open in this phone's view: `followUp` waits for a running turn to end (the PC
   * queues it), `steer` reaches the running turn now. Photos travel as base64 bytes, files as the
   * path the PC stored their upload at. `sendId`
   * (newSendId) names this message: the PC sends it once however often it is retried.
   */
  readonly send: (
    text: string,
    mode: "followUp" | "steer",
    attachments: readonly (ImageAttachment | FileAttachment)[],
    sendId: string,
  ) => Promise<void>;
  readonly setModel: (provider: string, modelId: string) => Promise<void>;
  readonly setThinking: (level: string) => Promise<void>;
  readonly setPermission: (permission: SessionPermission) => Promise<void>;
  readonly setPinned: (pinned: boolean) => Promise<void>;
  readonly archive: () => Promise<void>;
  readonly unarchive: () => Promise<void>;
  readonly answerQuestion: (callId: string, answer: UiAnswer) => Promise<void>;
  /** Asks the PC to load the project's models; they arrive with the next state. */
  readonly loadRuntime: () => Promise<void>;
}

export function useChatActions(workspaceId: string, sessionId: string): ChatActions {
  const store = usePegasusStore();
  return useMemo(() => {
    const call = (method: string, ...args: readonly unknown[]) =>
      store.call(method, args).then(() => undefined);
    const target = { workspaceId, sessionId };
    return {
      target,
      send: (text, mode, attachments, sendId) => {
        const options = {
          sessionId,
          ...(mode === "steer" ? { deliverAs: "steer" } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        };
        return store.call("sendText", [text, options], sendId).then(() => undefined);
      },
      setModel: (provider, modelId) =>
        call("setSessionModel", workspaceId, sessionId, provider, modelId),
      setThinking: (level) => call("setSessionThinkingLevel", workspaceId, sessionId, level),
      setPermission: (permission) =>
        call("setSessionPermission", workspaceId, sessionId, permission),
      setPinned: (pinned) => call("setSessionPinned", target, pinned),
      archive: () => call("archiveSession", target),
      unarchive: () => call("unarchiveSession", target),
      answerQuestion: (callId, answer) =>
        call("answerGenerativeUi", workspaceId, sessionId, callId, answer),
      loadRuntime: () => call("loadWorkspaceRuntime", workspaceId),
    };
  }, [store, workspaceId, sessionId]);
}

export function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
