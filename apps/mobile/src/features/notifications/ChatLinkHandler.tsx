import {
  CommonActions,
  StackActions,
  useNavigation,
  type NavigationProp,
} from "@react-navigation/native";
import { useEffect, useRef } from "react";
import { Linking } from "react-native";
import { parseChatLink } from "../../api/deep-link";
import type { RootStackParamList } from "../../navigation";
import { usePegasus } from "../../state/PegasusProvider";
import { useOverlay } from "../../ui";

/** The launch link has been read this launch. */
let launchLinkRead = false;

/**
 * Opens the chat a `pegasus://chat?workspace=…&session=…` link names (the tap on a ntfy alert),
 * from a cold start and while running. Waits for the PC's state; an unknown chat stays on home
 * with a toast. Unpaired, the pairing screen is already showing, so the link is dropped.
 * Renders nothing. Pairing links stay with PegasusProvider.
 */
export function ChatLinkHandler() {
  const navigation = useNavigation<NavigationProp<RootStackParamList>>();
  const pairing = usePegasus((v) => v.pairing);
  const state = usePegasus((v) => v.state);
  const overlay = useOverlay();
  const pending = useRef<ReturnType<typeof parseChatLink>>(null);
  // Set by the link effect, read by the state effect: one tick in this counter per new link.
  const stateRef = useRef(state);
  stateRef.current = state;

  const open = (target: NonNullable<ReturnType<typeof parseChatLink>>) => {
    const current = stateRef.current;
    if (!current) {
      pending.current = target;
      return;
    }
    pending.current = null;
    const session = current.workspaces
      .find((workspace) => workspace.id === target.workspaceId)
      ?.sessions.find((entry) => entry.id === target.sessionId);
    if (!session) {
      overlay.toast({ message: "That chat is no longer on your PC.", tone: "danger" });
      return;
    }
    const params: RootStackParamList["Chat"] = { ...target, title: session.title };
    navigation.dispatch((stack) => {
      const top = stack.routes[stack.index];
      const shown = top?.name === "Chat" ? (top.params as RootStackParamList["Chat"]) : null;
      return shown?.workspaceId === target.workspaceId && shown.sessionId === target.sessionId
        ? CommonActions.navigate("Chat", params)
        : StackActions.push("Chat", params);
    });
  };
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    if (!pairing) {
      pending.current = null;
      return;
    }
    const handle = (url: string | null | undefined) => {
      const target = parseChatLink(url);
      if (target) openRef.current(target);
    };
    if (!launchLinkRead) {
      launchLinkRead = true;
      Linking.getInitialURL()
        .then(handle)
        .catch(() => undefined);
    }
    const subscription = Linking.addEventListener("url", (event) => handle(event.url));
    return () => subscription.remove();
  }, [pairing]);

  useEffect(() => {
    if (state && pending.current) openRef.current(pending.current);
  }, [state]);

  return null;
}
