import { type LegendListRef } from "@legendapp/list/react-native";
import { KeyboardAwareLegendList, useKeyboardChatComposerInset } from "@legendapp/list/keyboard";
import { useFocusEffect } from "@react-navigation/native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AccessibilityInfo,
  StyleSheet,
  Text,
  View,
  type HostInstance,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import { KeyboardController, KeyboardStickyView } from "react-native-keyboard-controller";
import { scheduleOnRN } from "react-native-worklets";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { newSendId } from "../api/client";
import { sessionKey } from "../api/chats";
import { transcriptFor } from "../api/transcript-cache";
import type { PendingDialogAnswer, TranscriptItem, TranscriptMessage } from "../api/types";
import { LIMIT_WARNING_PERCENT, planStatus, resetsIn } from "../api/usage";
import { messageOf, useChatActions } from "../features/chat/actions";
import { copyText } from "../features/chat/ChatRows";
import { DialogStack, dialogsFor, type ChatDialog } from "../features/chat/Dialogs";
import { ImageViewer } from "../features/chat/ImageViewer";
import { LimitCard } from "../features/chat/LimitCard";
import { MessageActionsSheet, type MessageAction } from "../features/chat/MessageActionsSheet";
import {
  buildChatRows,
  canSendToCurrentChat,
  currentRunKey,
  isLimitFailure,
  isStopRequestedForRun,
  latestUserPromptId,
  newTranscriptRows,
  reuseChatRowIdentities,
  shouldTickStream,
  type ChatRow,
  type StreamMark,
} from "../features/chat/turns";
import type { MessageImage } from "../features/chat/wire";
import { countAgents } from "../features/chat/agent-summary";
import { AgentsPill, AgentsSheet, useChatAgents } from "../features/chat/Agents";
import { activityForTranscript } from "../features/chat/activity-state";
import { ChatTitle, type ChatStatus } from "../features/chat/ChatHeader";
import { Composer } from "../features/chat/Composer";
import { FloatingStatus, JumpToLatest } from "../features/chat/FloatingStatus";
import { selectionHaptic, TranscriptRow } from "../features/chat/TranscriptRow";
import { hasRuntime, modelsOf, permissionOf, sessionConfigOf } from "../features/chat/wire";
import type { RootStackParamList } from "../navigation";
import { usePegasus } from "../state/PegasusProvider";
import {
  BarButton,
  Button,
  EmptyState,
  GlassCard,
  Icon,
  PressableScale,
  Skeleton,
  Spinner,
  TopBar,
  useOverlay,
  type MenuSection,
} from "../ui";
import { hitSize, maxFontScale, radius, spacing, text, usePalette } from "../theme";

/** Past this many points from the end, the person is reading back: stop following, offer a jump. */
const FOLLOW_THRESHOLD = 120;

/**
 * One chat: its work log as it streams in, approvals and questions inline at its end, and the
 * composer that sends, queues or steers. A chat opened before draws its last copy at once while
 * the PC selects it; the live transcript then replaces it in place. The composer rides on the
 * keyboard and the list's end inset follows the composer's height, so the last message is never
 * covered. Everything is drawn from the PC's state; the screen only owns what was typed, which
 * rows are expanded, and whether the person scrolled up.
 */
export function ChatScreen({
  route,
  navigation,
}: NativeStackScreenProps<RootStackParamList, "Chat">) {
  const { workspaceId, sessionId, title: routeTitle } = route.params;
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const {
    state,
    transcript: liveTranscript,
    cachedTranscript,
    status,
    openChat,
    stop,
    answer,
    removeQueued,
    steerQueued,
    refresh,
  } = usePegasus();
  const actions = useChatActions(workspaceId, sessionId);
  const overlay = useOverlay();
  const [openError, setOpenError] = useState<string | null>(null);
  const [opening, setOpening] = useState(0);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [awayFromEnd, setAwayFromEnd] = useState(false);
  /** Transcript item ids present when the person scrolled away from the end. */
  const [readItemIds, setReadItemIds] = useState<ReadonlySet<string> | null>(null);
  const [stopRequestedFor, setStopRequestedFor] = useState<string | null>(null);
  const [viewing, setViewing] = useState<MessageImage | null>(null);
  const [fill, setFill] = useState<{ text: string; nonce: number } | null>(null);
  const list = useRef<LegendListRef>(null);
  // Swiping down on the composer or the pills closes the keyboard, like Messages and WhatsApp; the
  // transcript already does it by itself (keyboardDismissMode="interactive"). Only a clear downward
  // drag counts, so taps, text selection and sideways swipes still reach the controls.
  const dismissKeyboard = useCallback(() => {
    KeyboardController.dismiss().catch(() => undefined);
  }, []);
  const swipeDown = usePanGesture({
    activeOffsetY: 12,
    failOffsetX: [-24, 24],
    onDeactivate: (event) => {
      "worklet";
      if (event.translationY > 24 || event.velocityY > 500) scheduleOnRN(dismissKeyboard);
    },
  });
  const dock = useRef<HostInstance>(null);
  const { contentInsetEndAdjustment, onComposerLayout } = useKeyboardChatComposerInset(list, dock);

  const workspace = state?.workspaces.find((entry) => entry.id === workspaceId);
  const session = workspace?.sessions.find((entry) => entry.id === sessionId);
  const running = session?.status === "running";
  const live = status.state === "live";
  const key = sessionKey(workspaceId, sessionId);
  const config = sessionConfigOf(session);
  const models = useMemo(() => modelsOf(state, workspaceId), [state, workspaceId]);
  const modelsLoaded = hasRuntime(state, workspaceId);
  const permission = permissionOf(state, key);
  const dialogs = useMemo(
    () => dialogsFor(state, workspaceId, sessionId),
    [state, workspaceId, sessionId],
  );
  const asked = dialogs[0];
  const queued = state?.queuedComposerMessages ?? [];
  const agentCounts = countAgents(useChatAgents(workspaceId, sessionId));
  const plan = planStatus(state?.sessionUsageBySession?.[key]);

  // Opening a chat also tells the PC which chat this phone is looking at, so the transcript, the
  // queue and sendText all belong to the chat on screen after coming back from a child.
  useFocusEffect(
    useCallback(() => {
      setOpenError(null);
      openChat({ workspaceId, sessionId }).catch((reason: unknown) =>
        setOpenError(messageOf(reason)),
      );
    }, [openChat, sessionId, workspaceId, opening]),
  );

  // The model list comes with the project's runtime, which the PC loads on request.
  useEffect(() => {
    if (live && workspace && !modelsLoaded) actions.loadRuntime().catch(() => undefined);
  }, [actions, live, modelsLoaded, workspace]);

  const shown = transcriptFor(
    liveTranscript,
    { get: (w, s) => cachedTranscript({ workspaceId: w, sessionId: s }) },
    workspaceId,
    sessionId,
  );
  const stale = shown.stale;
  const canSend = canSendToCurrentChat(live, stale);
  const canSendRef = useRef(canSend);
  canSendRef.current = canSend;
  const items = useMemo(
    () => (shown.transcript ? shown.transcript.transcript.filter(isShown) : null),
    [shown.transcript],
  );
  const activity = useMemo(() => activityForTranscript(items ?? []), [items]);
  const runKey = currentRunKey(key, running, session?.runningSince, latestUserPromptId(items));
  const stopRequested = isStopRequestedForRun(stopRequestedFor, runKey);
  const itemIds = useMemo(() => new Set(items?.map((item) => item.id) ?? []), [items]);
  const itemIdsRef = useRef<ReadonlySet<string> | null>(null);
  itemIdsRef.current = items === null ? null : itemIds;
  useEffect(() => {
    if (awayFromEnd && readItemIds === null && itemIdsRef.current) {
      setReadItemIds(itemIdsRef.current);
    }
  }, [awayFromEnd, items, readItemIds]);
  const computedRows = useMemo(
    () =>
      buildChatRows(items ?? [], {
        running,
        ...(session?.runningSince ? { runningSince: session.runningSince } : {}),
        expanded,
      }),
    [items, running, session?.runningSince, expanded],
  );
  const previousRows = useRef<readonly ChatRow[]>([]);
  const built = useMemo(() => {
    const stableRows = reuseChatRowIdentities(computedRows, previousRows.current);
    previousRows.current = stableRows;
    return stableRows;
  }, [computedRows]);
  const { rows, unread } = useMemo(
    () => newTranscriptRows(built, items ?? [], readItemIds),
    [built, items, readItemIds],
  );
  const lastRowId = rows[rows.length - 1]?.id;

  // A new approval or question is news even when the phone is in hand: a warning tap.
  const askedId = asked?.dialog.requestId;
  useEffect(() => {
    if (!askedId) return;
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => undefined);
  }, [askedId]);

  // The run ending is the moment the person was waiting for: a haptic, and VoiceOver hears it.
  const wasRunning = useRef(running);
  useEffect(() => {
    if (!running) setStopRequestedFor(null);
    if (wasRunning.current && !running) {
      const failed = session?.status === "failed";
      Haptics.notificationAsync(
        failed ? Haptics.NotificationFeedbackType.Error : Haptics.NotificationFeedbackType.Success,
      ).catch(() => undefined);
      AccessibilityInfo.announceForAccessibility(
        failed ? "The agent stopped with an error" : "The agent finished",
      );
    }
    wasRunning.current = running;
  }, [running, session?.status]);

  // T3's stream haptics: a light tick as the reply grows, at most every 320 ms; opening a chat
  // mid-reply is silent.
  const lastItem = items?.[items.length - 1];
  const streamMark: StreamMark | null =
    running && lastItem?.kind === "message" && "role" in lastItem && lastItem.role === "assistant"
      ? { id: lastItem.id, length: lastItem.text.length }
      : null;
  const stream = useRef<{ seeded: boolean; mark: StreamMark | null; at: number }>({
    seeded: false,
    mark: null,
    at: 0,
  });
  useEffect(() => {
    const current = stream.current;
    const now = Date.now();
    const tick = current.seeded && shouldTickStream(current.mark, streamMark, current.at, now);
    stream.current = { seeded: items !== null, mark: streamMark, at: tick ? now : current.at };
    if (tick && !awayFromEnd) Haptics.selectionAsync().catch(() => undefined);
  }, [streamMark?.id, streamMark?.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const jumpToLatest = useCallback(() => {
    setAwayFromEnd(false);
    setReadItemIds(null);
    list.current?.scrollToEnd({ animated: true }).catch(() => undefined);
  }, []);

  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement, contentInset } = event.nativeEvent;
    const distance =
      contentSize.height + (contentInset?.bottom ?? 0) - layoutMeasurement.height - contentOffset.y;
    const away = distance > FOLLOW_THRESHOLD;
    setAwayFromEnd((current) => (current === away ? current : away));
    setReadItemIds((current) => (away ? (current ?? itemIdsRef.current) : null));
  }, []);

  const toggle = useCallback((id: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    selectionHaptic();
  }, []);

  // Subagents never take transcript space: one pill above the composer, the list in a sheet.
  const openAgents = useCallback(() => {
    selectionHaptic();
    overlay.openSheet(
      (close) => (
        <AgentsSheet
          onOpen={(agent) => {
            close();
            navigation.push("Chat", {
              workspaceId: agent.childWorkspaceId,
              sessionId: agent.childSessionId,
              title: agent.title,
            });
          }}
          sessionId={sessionId}
          workspaceId={workspaceId}
        />
      ),
      "Agents",
    );
  }, [navigation, overlay, sessionId, workspaceId]);

  const submitAnswer = useCallback(
    (dialog: ChatDialog, next: PendingDialogAnswer) =>
      answer({ workspaceId: dialog.workspaceId, sessionId: dialog.sessionId }, next),
    [answer],
  );

  const copyCode = useCallback(() => {
    Haptics.selectionAsync().catch(() => undefined);
    overlay.toast({ message: "Code copied", tone: "success" });
  }, [overlay]);

  // Long-press on a message: Copy; on the person's own prompt also Edit and Send again.
  const onMessageLongPress = useCallback(
    (message: TranscriptMessage) => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
      overlay.openSheet(
        (close) => {
          const items: MessageAction[] = [
            {
              id: "copy",
              label: "Copy",
              icon: "doc.on.doc",
              onPress: () => {
                close();
                overlay.toast(
                  copyText(message.text)
                    ? { message: "Copied", tone: "success" }
                    : { message: "Could not copy. Try again.", tone: "danger" },
                );
              },
            },
          ];
          if (message.role === "user") {
            items.push(
              {
                id: "edit",
                label: "Edit and send",
                icon: "pencil",
                onPress: () => {
                  close();
                  setFill({ text: message.text, nonce: Date.now() });
                },
              },
              {
                id: "again",
                label: running ? "Queue again" : "Send again",
                icon: "arrow.clockwise",
                onPress: () => {
                  close();
                  if (!canSendRef.current) {
                    overlay.toast({
                      message: "Wait for this chat to connect before sending again.",
                      tone: "neutral",
                    });
                    return;
                  }
                  actions
                    .send(message.text, "followUp", [], newSendId())
                    .then(() => list.current?.scrollToEnd({ animated: true }))
                    .catch((reason: unknown) =>
                      overlay.toast({ message: `Not sent: ${messageOf(reason)}`, tone: "danger" }),
                    );
                },
              },
            );
          }
          return <MessageActionsSheet actions={items} message={message} />;
        },
        message.role === "user" ? "Your message" : "Reply",
      );
    },
    [actions, overlay, running],
  );

  const rowActions = useMemo(
    () => ({ onLongPress: onMessageLongPress, onOpenImage: setViewing, onCopyCode: copyCode }),
    [copyCode, onMessageLongPress],
  );

  const title = session?.title || routeTitle || "Chat";
  const model = models.find(
    (entry) => entry.providerId === config.provider && entry.modelId === config.modelId,
  );
  const subtitle = [workspace?.name, model?.label ?? config.modelId].filter(Boolean).join(" · ");
  const headerStatus: ChatStatus = !live
    ? "offline"
    : asked
      ? "waiting"
      : running
        ? "working"
        : session?.status === "failed"
          ? "failed"
          : "idle";

  const menu = useMemo<MenuSection[]>(() => {
    const fail = (label: string) => (reason: unknown) =>
      overlay.toast({ message: `${label}: ${messageOf(reason)}`, tone: "danger" });
    const sections: MenuSection[] = [
      {
        items: [
          {
            id: "review",
            label: "Review changes",
            icon: "doc.text.magnifyingglass",
            onPress: () => navigation.navigate("Review", { workspaceId, sessionId }),
          },
          {
            id: "map",
            label: "Map this project",
            icon: "map",
            onPress: () =>
              navigation.navigate("Atlas", {
                workspaceId:
                  workspace?.kind === "worktree" && workspace.rootWorkspaceId
                    ? workspace.rootWorkspaceId
                    : workspaceId,
                title: workspace?.name ?? "Project",
              }),
          },
          {
            id: "usage",
            label: "Usage",
            icon: "gauge.with.dots.needle.33percent",
            onPress: () => navigation.navigate("Usage", { workspaceId, sessionId }),
          },
          {
            id: "new",
            label: "New chat in this project",
            icon: "square.and.pencil",
            onPress: () =>
              navigation.navigate("NewChat", {
                workspaceId:
                  workspace?.kind === "worktree" && workspace.rootWorkspaceId
                    ? workspace.rootWorkspaceId
                    : workspaceId,
              }),
          },
        ],
      },
    ];
    if (session) {
      sections.push({
        items: [
          {
            id: "pin",
            label: session.pinnedAt ? "Unpin" : "Pin",
            icon: session.pinnedAt ? "pin.slash" : "pin",
            onPress: () =>
              actions.setPinned(!session.pinnedAt).catch(fail("Could not change the pin")),
          },
          session.archivedAt
            ? {
                id: "unarchive",
                label: "Unarchive",
                icon: "tray.and.arrow.up",
                onPress: () => actions.unarchive().catch(fail("Could not unarchive the chat")),
              }
            : {
                id: "archive",
                label: "Archive",
                icon: "archivebox",
                destructive: true,
                onPress: () =>
                  void overlay
                    .confirm({
                      title: "Archive this chat?",
                      message: "It leaves the list. You can find it on the PC.",
                      confirmLabel: "Archive",
                      destructive: true,
                    })
                    .then((ok) => {
                      if (!ok) return;
                      actions
                        .archive()
                        .then(() => navigation.goBack())
                        .catch(fail("Could not archive the chat"));
                    }),
              },
        ],
      });
    }
    return sections;
  }, [actions, navigation, overlay, session, sessionId, workspace, workspaceId]);

  // T3's usage-limit recovery card: the turn ended on the provider's limit.
  const lastRow = built[built.length - 1];
  const limitHit = !running && lastRow?.kind === "error" && isLimitFailure(lastRow.label);
  const resumesAt = limitHit ? limitResumeOf(state, workspaceId, sessionId) : null;

  const banner =
    status.state === "retrying"
      ? {
          tone: "warning" as const,
          line: `${status.reason} Retrying in ${Math.max(1, Math.round(status.inMs / 1000))} s. Showing the last update.`,
        }
      : status.state === "revoked"
        ? { tone: "warning" as const, line: status.reason }
        : status.state === "connecting" && state
          ? { tone: "quiet" as const, line: "Reconnecting…" }
          : stale && !openError
            ? { tone: "quiet" as const, line: "Loading the latest…" }
            : null;

  const limitReset = plan ? resetsIn(plan.resetsAt, Date.now()) : null;
  const sessionGone = Boolean(state) && !session;
  const since = running && session?.runningSince ? Date.parse(session.runningSince) : NaN;
  // Until the PC has this chat selected, a send would land in whichever chat it had open.
  let body: ReactNode;
  if (sessionGone) {
    body = (
      <View style={styles.center}>
        <EmptyState
          icon="questionmark.bubble"
          action={
            <Button label="Back to chats" onPress={() => navigation.goBack()} variant="secondary" />
          }
          message="It was deleted or archived on the PC."
          title="This chat is not on the PC"
        />
      </View>
    );
  } else if (items === null && openError) {
    body = (
      <View style={styles.center}>
        <EmptyState
          icon="exclamationmark.triangle"
          action={
            <Button
              label="Try again"
              onPress={() => setOpening((value) => value + 1)}
              variant="primary"
            />
          }
          message={`${openError} Check that the PC is awake, then try again.`}
          title="Could not open this chat"
        />
      </View>
    );
  } else if (items === null) {
    body = (
      <View accessibilityLabel="Loading the chat" accessible style={styles.skeleton}>
        <View style={styles.skeletonUser}>
          <Skeleton height={40} rounded={radius.lg} width="60%" />
        </View>
        <Skeleton width="92%" />
        <Skeleton width="84%" />
        <Skeleton width="70%" />
        <Skeleton height={44} rounded={radius.md} />
        <Skeleton width="88%" />
        <Skeleton width="56%" />
      </View>
    );
  } else {
    body = (
      <KeyboardAwareLegendList
        ListEmptyComponent={
          asked || rows.length > 0 ? null : (
            <View style={styles.center}>
              <EmptyState
                icon={running ? "ellipsis.bubble" : "bubble.left"}
                message={
                  running
                    ? "The first reply is on its way."
                    : "Ask for a change, a review or an answer."
                }
                title={running ? "Working on it" : "Start the conversation"}
              />
            </View>
          )
        }
        ListFooterComponent={
          <View style={styles.footer}>
            {limitHit ? (
              <LimitCard
                onUsage={() => navigation.navigate("Usage", { workspaceId, sessionId })}
                provider={plan?.provider ?? null}
                resets={limitReset}
                resumesAt={resumesAt}
              />
            ) : null}
            <DialogStack dialogs={dialogs} onAnswer={submitAnswer} />
          </View>
        }
        alignItemsAtEnd
        contentContainerStyle={styles.content}
        // The TopBar already clears the status bar; an automatic inset here would add it twice.
        contentInsetAdjustmentBehavior="never"
        contentInsetEndAdjustment={contentInsetEndAdjustment}
        data={rows}
        estimatedItemSize={88}
        extraData={expanded}
        getItemType={(row) => row.kind}
        initialScrollAtEnd
        keyExtractor={(row) => row.id}
        keyboardDismissMode="interactive"
        keyboardLiftBehavior="whenAtEnd"
        keyboardOffset={dockOffset(insets.bottom)}
        keyboardShouldPersistTaps="handled"
        maintainScrollAtEnd
        maintainScrollAtEndThreshold={0.15}
        maintainVisibleContentPosition
        onScroll={onScroll}
        ref={list}
        renderItem={({ item }) => (
          <TranscriptRow
            actions={rowActions}
            expanded={expanded.has(item.id)}
            isLast={item.id === lastRowId}
            onToggle={toggle}
            row={item}
            sessionId={sessionId}
            sessionRunning={running}
            workspaceId={workspaceId}
          />
        )}
        scrollEventThrottle={32}
      />
    );
  }

  return (
    <View style={[styles.screen, { backgroundColor: palette.background }]}>
      <TopBar
        back
        center={
          <ChatTitle activity={activity} status={headerStatus} subtitle={subtitle} title={title} />
        }
        trailing={<BarButton accessibilityLabel="Chat actions" icon="ellipsis" menu={menu} />}
      />
      {banner ? (
        <PressableScale
          accessibilityHint={banner.tone === "warning" ? "Tries to reconnect now" : undefined}
          accessibilityLiveRegion="polite"
          disabled={banner.tone !== "warning"}
          onPress={() =>
            refresh().catch((reason: unknown) =>
              overlay.toast({ message: messageOf(reason), tone: "danger" }),
            )
          }
          style={[
            styles.banner,
            { backgroundColor: banner.tone === "warning" ? palette.warningTint : palette.surface },
          ]}
        >
          {banner.tone === "warning" ? (
            <Icon name="wifi.exclamationmark" color={palette.warningText} size={14} />
          ) : (
            <Spinner color={palette.textMuted} size={12} />
          )}
          <Text
            maxFontSizeMultiplier={maxFontScale.chrome}
            style={[
              text.footnote,
              styles.flex,
              { color: banner.tone === "warning" ? palette.warningText : palette.textMuted },
            ]}
          >
            {banner.line}
          </Text>
          {banner.tone === "warning" ? (
            <Text
              maxFontSizeMultiplier={maxFontScale.chrome}
              style={[text.footnote, styles.semibold, { color: palette.warningText }]}
            >
              Try again
            </Text>
          ) : null}
        </PressableScale>
      ) : null}

      <View style={styles.flex}>{body}</View>

      {!sessionGone ? (
        // Floating glass over the transcript, as in modern chat apps: the list scrolls under the
        // pills and the composer and pads its end by the dock's height, so the last message still
        // clears it. With the keyboard up the dock rises by transform and the list adds that height.
        <KeyboardStickyView
          offset={{ closed: 0, opened: dockOffset(insets.bottom) }}
          pointerEvents="box-none"
          style={styles.dock}
        >
          <GestureDetector gesture={swipeDown}>
            <View onLayout={onComposerLayout} pointerEvents="box-none" ref={dock}>
              {/* The pills keep the right edge free, so the arrow floats beside them, never in a
                row of its own: showing or hiding it moves nothing. */}
              <View pointerEvents="box-none" style={styles.pills}>
                {agentCounts.total > 0 && items !== null ? (
                  <AgentsPill counts={agentCounts} onPress={openAgents} />
                ) : null}
                <FloatingStatus
                  stopping={stopRequested}
                  working={
                    running && !Number.isNaN(since)
                      ? {
                          since,
                          activity,
                          ...(session?.currentStep ? { step: session.currentStep } : {}),
                        }
                      : null
                  }
                />
                {plan && plan.usedPercent >= LIMIT_WARNING_PERCENT ? (
                  <GlassCard padded={false} style={styles.usageCard}>
                    <PressableScale
                      accessibilityHint="Opens usage"
                      accessibilityRole="button"
                      onPress={() => navigation.navigate("Usage", { workspaceId, sessionId })}
                      style={styles.limit}
                    >
                      <Icon
                        name="gauge.with.dots.needle.67percent"
                        color={palette.warningText}
                        size={12}
                      />
                      <Text
                        maxFontSizeMultiplier={maxFontScale.chrome}
                        style={[text.caption, { color: palette.warningText }]}
                      >
                        {plan.provider} usage {Math.round(plan.usedPercent)}%
                        {limitReset ? ` · ${limitReset}` : ""}
                      </Text>
                    </PressableScale>
                  </GlassCard>
                ) : null}
                {awayFromEnd && items !== null && rows.length > 0 ? (
                  <View pointerEvents="box-none" style={styles.jump}>
                    <JumpToLatest onJump={jumpToLatest} unread={unread} />
                  </View>
                ) : null}
              </View>
              <Composer
                actions={actions}
                bottomInset={insets.bottom}
                config={config}
                live={canSend}
                models={models}
                modelsLoaded={modelsLoaded}
                onRemoveQueued={removeQueued}
                onSent={jumpToLatest}
                onSteerQueued={steerQueued}
                fill={fill}
                onStop={() => {
                  if (!runKey) return Promise.resolve();
                  setStopRequestedFor(runKey);
                  return stop({ workspaceId, sessionId }).catch((reason: unknown) => {
                    setStopRequestedFor((current) => (current === runKey ? null : current));
                    throw reason;
                  });
                }}
                permission={permission}
                queued={stale || items === null ? [] : queued}
                running={running}
                runKey={runKey}
              />
            </View>
          </GestureDetector>
        </KeyboardStickyView>
      ) : null}
      <ImageViewer image={viewing} onClose={() => setViewing(null)} />
    </View>
  );
}

/**
 * When the PC will continue this chat after a usage limit: its active "Continue after limit"
 * scheduled task for this chat (desktop electron/usage/limit-resume.ts), as a local time.
 */
function limitResumeOf(state: unknown, workspaceId: string, sessionId: string): string | null {
  const tasks: unknown = (state as { readonly scheduledTasks?: unknown } | null)?.scheduledTasks;
  if (!Array.isArray(tasks)) return null;
  for (const task of tasks as readonly Record<string, unknown>[]) {
    const target = task?.target as Record<string, unknown> | undefined;
    if (
      task?.status !== "active" ||
      typeof task.title !== "string" ||
      !task.title.startsWith("Continue after limit") ||
      target?.workspaceId !== workspaceId ||
      target?.sessionId !== sessionId ||
      typeof task.nextRunAt !== "string"
    )
      continue;
    const at = new Date(task.nextRunAt);
    if (Number.isNaN(at.getTime())) continue;
    return at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  return null;
}

/**
 * How far the docked composer sinks while the keyboard is up: the safe-area part of its bottom
 * padding, which the keyboard already covers (Composer pads max(bottomInset, 8)).
 */
function dockOffset(bottomInset: number): number {
  return Math.max(0, Math.max(bottomInset, spacing.sm) - spacing.sm);
}

function isShown(item: TranscriptItem): boolean {
  return ["message", "thinking", "tool", "activity", "custom"].includes(item.kind);
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  flex: { flex: 1 },
  semibold: { fontWeight: "600" },
  banner: {
    marginHorizontal: spacing.md,
    marginBottom: spacing.xs,
    borderRadius: radius.md2,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  center: { flex: 1, justifyContent: "center" },
  content: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
    gap: spacing.md,
  },
  footer: { gap: spacing.md, paddingTop: spacing.xs },
  // Top-aligned under the header like the desktop's transcript skeleton, not against the dock.
  skeleton: { flex: 1, padding: spacing.lg, gap: spacing.md },
  skeletonUser: { alignItems: "flex-end" },
  dock: { position: "absolute", left: 0, right: 0, bottom: 0 },
  // Room on the right of every pill row for the arrow (44 pt plus a gap), shown or not.
  pills: { paddingRight: hitSize.min + spacing.sm },
  // Bottom right of the pill rows, just above the composer; with no pills it rises above it.
  jump: { position: "absolute", right: spacing.gutter, bottom: spacing.xs },
  usageCard: { alignSelf: "center", borderRadius: radius.pill },
  limit: {
    alignSelf: "center",
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    minHeight: 32,
    justifyContent: "center",
    paddingHorizontal: spacing.md,
  },
});
