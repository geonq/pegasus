import * as Haptics from "expo-haptics";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type HostInstance,
} from "react-native";
import { relativeTime, waitingLabel, type ChatRow } from "../../api/chats";
import {
  Icon,
  StatusDot,
  SwipeRow,
  useOverlay,
  type DotStatus,
  type MenuSection,
  type SwipeAction,
} from "../../ui";
import { cleanPreview, cleanTitle, elapsed } from "./home-text";
import { isAccessibilityFontScale, scaledLineHeight } from "../../ui/accessibility-layout";
import { hitSize, maxFontScale, radius, spacing, text, usePalette, weight } from "../../theme";

export interface ChatRowActions {
  readonly open: (row: ChatRow) => void;
  readonly setPinned: (row: ChatRow, pinned: boolean) => void;
  readonly archive: (row: ChatRow) => void;
  readonly markRead: (row: ChatRow) => void;
  readonly newChatIn: (row: ChatRow) => void;
  readonly review: (row: ChatRow) => void;
}

type Tone = "warning" | "danger" | "success" | "muted";

/**
 * The state word that leads the row's second line, coloured by state, and what follows it: what the
 * chat waits for, that it failed, or that it is working (with the run's clock); otherwise only the
 * last thing it said. Like Orca's "Needs input · preview" (MobileAgentListRows.tsx:285) and T3's
 * status label with its ticking duration (thread-list-v2-items.tsx:104-200).
 */
function stateOf(row: ChatRow): {
  readonly word: string;
  readonly tone: Tone;
  readonly rest: string;
} {
  const preview = cleanPreview(row.session.preview);
  const waiting = waitingLabel(row.pendingDialogs);
  if (waiting) return { word: waiting, tone: "warning", rest: preview };
  if (row.session.status === "failed") return { word: "Failed", tone: "danger", rest: preview };
  if (row.session.status === "running") {
    return { word: "Working", tone: "success", rest: row.session.currentStep || preview };
  }
  // A parent whose subagents still run or wait sits under Working or Needs you with no run of its own.
  if (row.section === "working") return { word: "Agents working", tone: "success", rest: preview };
  if (row.section === "needs-you")
    return { word: "Agent needs you", tone: "warning", rest: preview };
  return { word: "", tone: "muted", rest: preview || "No messages yet" };
}

/** The run's clock, ticking on its own so the list does not re-render every few seconds. */
function RunClock({ since, color }: { readonly since: string; readonly color: string }) {
  const { fontScale } = useWindowDimensions();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);
  const value = elapsed(since, now);
  if (!value) return null;
  return (
    <Text
      style={[
        styles.tabular,
        { lineHeight: scaledLineHeight(text.subheadline.lineHeight, fontScale), color },
      ]}
    >
      {" "}
      {value}
    </Text>
  );
}

/**
 * One chat in the home list, in its section's floating card. The status mark sits on the title's
 * line; under the title the state word and what the chat said last (two lines, Orca's row); then a
 * quiet footer with the project (where projects mix), the model and the agents it started (T3's
 * provider label). Swipe left to pin or archive, right to mark read; long press opens the Pegasus
 * menu with every action, and VoiceOver gets the same actions, so nothing needs a gesture.
 */
export const ChatListRow = memo(function ChatListRow({
  row,
  showProject,
  model,
  actions,
  nowMs,
  first,
  last,
}: {
  readonly row: ChatRow;
  /** On in Needs you, Working, Pinned, Unread and search, where chats of every project mix. */
  readonly showProject: boolean;
  /** The chat's model, short ("Opus 5.5"); empty when the PC did not say. */
  readonly model?: string;
  readonly actions: ChatRowActions;
  readonly nowMs: number;
  /** Where the row sits in its section's card, for its corners and hairlines. */
  readonly first: boolean;
  readonly last: boolean;
}) {
  const palette = usePalette();
  const { fontScale } = useWindowDimensions();
  const largeText = isAccessibilityFontScale(fontScale);
  const { openMenu } = useOverlay();
  const face = useRef<HostInstance>(null);
  const { session } = row;
  const pinned = Boolean(session.pinnedAt);
  const running = session.status === "running";
  const waiting = row.pendingDialogs.length > 0;
  const failed = session.status === "failed";
  const unread = session.hasUnseenUpdate;
  const title = cleanTitle(session.title);
  const when = relativeTime(session.lastInteractedAt ?? session.updatedAt, nowMs);
  const state = stateOf(row);
  const footer = [
    showProject ? row.workspace.name : "",
    model ?? "",
    row.childCount > 0 ? `${row.childCount} ${row.childCount === 1 ? "agent" : "agents"}` : "",
  ].filter(Boolean);
  const status: DotStatus = running
    ? "running"
    : waiting
      ? "waiting"
      : failed
        ? "failed"
        : row.section === "working"
          ? "running"
          : unread
            ? "unread"
            : "idle";
  const stateColor =
    state.tone === "warning"
      ? palette.warningText
      : state.tone === "danger"
        ? palette.dangerText
        : state.tone === "success"
          ? palette.successText
          : palette.textMuted;

  const menu = useMemo<MenuSection[]>(
    () => [
      {
        items: [
          { id: "open", label: "Open", icon: "bubble.left", onPress: () => actions.open(row) },
          {
            id: "review",
            label: "Review changes",
            icon: "doc.text.magnifyingglass",
            onPress: () => actions.review(row),
          },
          {
            id: "new",
            label: `New chat in ${row.workspace.name}`,
            icon: "square.and.pencil",
            onPress: () => actions.newChatIn(row),
          },
        ],
      },
      {
        items: [
          {
            id: "pin",
            label: pinned ? "Unpin" : "Pin",
            icon: pinned ? "pin.slash" : "pin",
            onPress: () => actions.setPinned(row, !pinned),
          },
          ...(unread
            ? [
                {
                  id: "read",
                  label: "Mark read",
                  icon: "checkmark.circle",
                  onPress: () => actions.markRead(row),
                },
              ]
            : []),
          {
            id: "archive",
            label: "Archive",
            icon: "archivebox",
            destructive: true,
            onPress: () => actions.archive(row),
          },
        ],
      },
    ],
    [actions, pinned, row, unread],
  );

  // The same actions as the menu's second group, in the same order: pin, (read), archive.
  const trailing: SwipeAction[] = [
    {
      id: "pin",
      label: pinned ? "Unpin" : "Pin",
      icon: pinned ? "pin.slash.fill" : "pin.fill",
      fill: palette.accent,
      ink: palette.onAccent,
      onPress: () => actions.setPinned(row, !pinned),
    },
    {
      id: "archive",
      label: "Archive",
      icon: "archivebox.fill",
      fill: palette.primaryFill,
      ink: palette.onPrimary,
      onPress: () => actions.archive(row),
    },
  ];
  const leading: SwipeAction[] = unread
    ? [
        {
          id: "read",
          label: "Read",
          icon: "checkmark.circle.fill",
          fill: palette.success,
          ink: palette.onPrimary,
          onPress: () => actions.markRead(row),
        },
      ]
    : [];

  const corners = {
    borderTopLeftRadius: first ? radius.float : 0,
    borderTopRightRadius: first ? radius.float : 0,
    borderBottomLeftRadius: last ? radius.float : 0,
    borderBottomRightRadius: last ? radius.float : 0,
  };

  return (
    <View
      style={[
        styles.card,
        corners,
        {
          backgroundColor: palette.surfaceElevated,
          borderColor: palette.borderDefault,
          borderTopWidth: first ? StyleSheet.hairlineWidth : 0,
          borderBottomWidth: last ? StyleSheet.hairlineWidth : 0,
        },
      ]}
    >
      <SwipeRow leading={leading} style={corners} trailing={trailing}>
        <Pressable
          accessibilityActions={[
            { name: "longpress", label: "More actions" },
            { name: "review", label: "Review changes" },
            { name: "pin", label: pinned ? "Unpin" : "Pin" },
            ...(unread ? [{ name: "read", label: "Mark read" }] : []),
            { name: "archive", label: "Archive" },
          ]}
          accessibilityHint="Opens the chat. Swipe for pin, archive and mark read, or long press for more."
          accessibilityLabel={[
            title,
            unread ? "unread" : null,
            pinned ? "pinned" : null,
            state.word
              ? running && session.runningSince
                ? `${state.word} for ${elapsed(session.runningSince, nowMs)}`
                : state.word
              : null,
            state.rest,
            ...footer,
            when,
          ]
            .filter(Boolean)
            .join(", ")}
          accessibilityRole="button"
          delayLongPress={320}
          onAccessibilityAction={(event) => {
            const name = event.nativeEvent.actionName;
            if (name === "pin") actions.setPinned(row, !pinned);
            else if (name === "archive") actions.archive(row);
            else if (name === "read") actions.markRead(row);
            else if (name === "review") actions.review(row);
            else if (name === "longpress") openRowMenu();
          }}
          onLongPress={() => {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
            openRowMenu();
          }}
          onPress={() => actions.open(row)}
          ref={face}
          style={({ pressed }) => [
            styles.row,
            corners,
            { backgroundColor: pressed ? palette.surface : palette.surfaceElevated },
          ]}
        >
          <View style={styles.lead}>
            <StatusDot status={status} />
          </View>
          <View style={styles.body}>
            <View style={styles.titleLine}>
              <Text
                numberOfLines={largeText ? 2 : undefined}
                style={[
                  text.subheadline,
                  styles.flex,
                  {
                    lineHeight: scaledLineHeight(text.subheadline.lineHeight, fontScale),
                    color: palette.textStrong,
                    fontWeight: unread || waiting ? weight.semibold : weight.medium,
                  },
                ]}
              >
                {title}
              </Text>
              {pinned ? <Icon color={palette.textSoft} name="pin.fill" size={10} /> : null}
              {!largeText ? (
                <Text style={[text.caption, styles.tabular, { color: palette.textSoft }]}>
                  {when}
                </Text>
              ) : null}
            </View>
            {state.word ? (
              <Text
                numberOfLines={largeText ? undefined : 2}
                style={[
                  text.footnote,
                  {
                    lineHeight: scaledLineHeight(text.footnote.lineHeight, fontScale),
                    color: stateColor,
                    fontWeight: weight.semibold,
                  },
                ]}
              >
                {state.word}
                {running && session.runningSince ? (
                  <RunClock color={stateColor} since={session.runningSince} />
                ) : null}
              </Text>
            ) : null}
            {state.rest ? (
              <Text
                numberOfLines={largeText ? undefined : 2}
                style={[
                  text.footnote,
                  {
                    lineHeight: scaledLineHeight(text.footnote.lineHeight, fontScale),
                    color: palette.textMuted,
                  },
                ]}
              >
                {state.rest}
              </Text>
            ) : null}
            {largeText ? (
              <Text
                style={[
                  text.caption,
                  styles.tabular,
                  {
                    lineHeight: scaledLineHeight(text.caption.lineHeight, fontScale),
                    color: palette.textSoft,
                  },
                ]}
              >
                {when}
              </Text>
            ) : null}
            {footer.length > 0 ? (
              <View style={[styles.footer, largeText ? styles.footerLarge : null]}>
                {row.childCount > 0 ? (
                  <Icon color={palette.textSoft} name="person.2.fill" size={10} />
                ) : null}
                <Text
                  numberOfLines={largeText ? undefined : 2}
                  style={[
                    text.caption,
                    styles.flex,
                    {
                      lineHeight: scaledLineHeight(text.caption.lineHeight, fontScale),
                      color: palette.textSoft,
                    },
                  ]}
                >
                  {footer.join(" · ")}
                </Text>
                {waiting && row.pendingDialogs.length > 1 ? (
                  <View style={[styles.count, { backgroundColor: palette.warningTint }]}>
                    <Text
                      maxFontSizeMultiplier={maxFontScale.chrome}
                      style={[
                        text.caption2,
                        styles.tabular,
                        {
                          lineHeight: scaledLineHeight(
                            text.caption2.lineHeight,
                            Math.min(fontScale, maxFontScale.chrome),
                          ),
                          color: palette.warningText,
                        },
                      ]}
                    >
                      {row.pendingDialogs.length}
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        </Pressable>
      </SwipeRow>
      {!last ? (
        <View style={[styles.separator, { backgroundColor: palette.borderDefault }]} />
      ) : null}
    </View>
  );

  function openRowMenu() {
    face.current?.measureInWindow((x, y, width, height) =>
      openMenu({ x, y, width, height }, menu, title),
    );
  }
});

/** The last row of a folded project's card: shows the chats it hides (T3's "Show more"). */
export function ShowMoreRow({
  hidden,
  onPress,
}: {
  readonly hidden: number;
  readonly onPress: () => void;
}) {
  const palette = usePalette();
  const { fontScale } = useWindowDimensions();
  return (
    <View
      style={[
        styles.card,
        styles.moreCard,
        { backgroundColor: palette.surfaceElevated, borderColor: palette.borderDefault },
      ]}
    >
      <Pressable
        accessibilityHint="Lists every chat in this project"
        accessibilityLabel={`Show ${hidden} more ${hidden === 1 ? "chat" : "chats"}`}
        accessibilityRole="button"
        onPress={onPress}
        style={({ pressed }) => [
          styles.more,
          { backgroundColor: pressed ? palette.surface : "transparent" },
        ]}
      >
        <Text
          style={[
            text.footnote,
            {
              lineHeight: scaledLineHeight(text.footnote.lineHeight, fontScale),
              color: palette.accentText,
              fontWeight: weight.semibold,
            },
          ]}
        >
          Show {hidden} more
        </Text>
        <Icon color={palette.accentText} name="chevron.down" size={11} weight="semibold" />
      </Pressable>
    </View>
  );
}

const STATUS_COLUMN = 32;

const styles = StyleSheet.create({
  card: {
    marginHorizontal: spacing.md,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    minHeight: hitSize.min + 20,
    paddingVertical: spacing.md,
    paddingRight: spacing.lg,
  },
  // Top-aligned with the title's 20 pt line, so the mark tracks the title as rows grow (Orca).
  lead: { width: STATUS_COLUMN, height: 20, alignItems: "center", justifyContent: "center" },
  body: { flex: 1, minWidth: 0, gap: 3 },
  titleLine: { flexDirection: "row", alignItems: "flex-start", gap: spacing.sm2, minHeight: 20 },
  footer: { flexDirection: "row", alignItems: "flex-start", gap: spacing.xs, marginTop: 1 },
  footerLarge: { flexWrap: "wrap" },
  flex: { flex: 1, minWidth: 0 },
  tabular: { fontVariant: ["tabular-nums"] },
  count: {
    minWidth: 18,
    height: 18,
    paddingHorizontal: spacing.sm2,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: STATUS_COLUMN },
  moreCard: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomLeftRadius: radius.float,
    borderBottomRightRadius: radius.float,
    overflow: "hidden",
  },
  more: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm2,
    minHeight: hitSize.min,
    paddingLeft: STATUS_COLUMN,
  },
});
