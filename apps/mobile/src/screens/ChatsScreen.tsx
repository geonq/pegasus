import { AnimatedLegendList } from "@legendapp/list/reanimated";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type HostInstance,
} from "react-native";
import { LinearTransition, ReduceMotion, useSharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { buildHome, projectsOf, type ChatRow } from "../api/chats";
import { modelLabel } from "../api/model-choices";
import { sessionConfigOf } from "../features/chat/wire";
import { ChatListRow, ShowMoreRow, type ChatRowActions } from "../features/home/ChatListRow";
import { ConnectionBanner } from "../features/home/ConnectionBanner";
import { homeItems, type HomeItem } from "../features/home/home-items";
import { clockTime, homeSummary, modelName } from "../features/home/home-text";
import {
  filterHome,
  homeCounts,
  scopedHomeCounts,
  unreadRows,
  type HomeFilter,
} from "../features/home/home-view";
import type { RootStackParamList } from "../navigation";
import { usePegasus, usePegasusStore } from "../state/PegasusProvider";
import { scaledLineHeight } from "../ui/accessibility-layout";
import {
  BarButton,
  Button,
  Chip,
  EmptyState,
  Icon,
  PageTitle,
  Skeleton,
  GlassHeader,
  TopBar,
  useTopBarHeight,
  useOverlay,
} from "../ui";
import {
  hitSize,
  maxFontScale,
  radius,
  spacing,
  text,
  usePalette,
  useScheme,
  weight,
} from "../theme";

// T3's list row transition (threadListAnimations.ts): rows slide to their new place in 180 ms when
// a chat moves section, is archived or a project unfolds; Reduce Motion drops it.
const ROW_LAYOUT = LinearTransition.duration(180).reduceMotion(ReduceMotion.System);

/**
 * Every chat on the PC, laid out like the desktop sidebar: Needs you, Working, Pinned, then every
 * project (new ones arrive live), each section one floating card of rows. Above the list: the PC's
 * name and its connection (tap for Settings), the search, and Orca's filters (All, Needs you,
 * Unread with counts, Mark all read) with T3's project scope. Long projects fold after their five
 * newest chats. Pull to refresh; swipe or long press a row for pin, archive and mark read.
 */
export function ChatsScreen({ navigation }: NativeStackScreenProps<RootStackParamList, "Chats">) {
  const palette = usePalette();
  const scheme = useScheme();
  const { fontScale } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [headerHeight, setHeaderHeight] = useState(useTopBarHeight());
  const overlay = useOverlay();
  const state = usePegasus((v) => v.state);
  const status = usePegasus((v) => v.status);
  const pairing = usePegasus((v) => v.pairing);
  const { refresh, setPinned, archive, unarchive, markRead } = usePegasusStore();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<HomeFilter>("all");
  const [projectId, setProjectId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [refreshing, setRefreshing] = useState(false);
  const scrollY = useSharedValue(0);
  const scopeRef = useRef<HostInstance>(null);
  // Relative times tick once a minute, not on every state change.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  // When the last state arrived, for "Offline · last update 9:38" (T3's cached-data notice).
  const [stateAt, setStateAt] = useState<number | null>(null);
  useEffect(() => {
    if (state) setStateAt(Date.now());
  }, [state]);

  const projects = useMemo(() => (state ? projectsOf(state) : []), [state]);
  // A project removed on the PC drops its scope instead of showing an empty list.
  const scope = projects.find((project) => project.id === projectId) ?? null;
  const full = useMemo(() => (state ? buildHome(state) : []), [state]);
  const counts = useMemo(() => homeCounts(full), [full]);
  const chipCounts = useMemo(() => scopedHomeCounts(full, scope?.id), [full, scope?.id]);
  const sections = useMemo(
    () => (state ? filterHome(buildHome(state, query), query ? "all" : filter, scope?.id) : []),
    [state, query, filter, scope?.id],
  );
  const items = useMemo<HomeItem[]>(() => homeItems(sections, expanded), [sections, expanded]);
  const models = useMemo(() => {
    const labels = new Map<string, string>();
    const runtimes = (state as { runtimeByWorkspace?: Record<string, { models?: unknown }> } | null)
      ?.runtimeByWorkspace;
    for (const runtime of Object.values(runtimes ?? {})) {
      for (const model of Array.isArray(runtime.models) ? runtime.models : []) {
        const { modelId, label } = model as { modelId?: unknown; label?: unknown };
        if (typeof modelId === "string" && typeof label === "string")
          labels.set(modelId, modelLabel(modelId, label));
      }
    }
    return labels;
  }, [state]);

  const actions = useMemo<ChatRowActions>(() => {
    const fail = (what: string) => (reason: unknown) =>
      overlay.toast({
        message: `${what}: ${reason instanceof Error ? reason.message : String(reason)}`,
        tone: "danger",
      });
    const target = (row: ChatRow) => ({ workspaceId: row.workspace.id, sessionId: row.session.id });
    return {
      open: (row) => navigation.navigate("Chat", { ...target(row), title: row.session.title }),
      review: (row) => navigation.navigate("Review", target(row)),
      setPinned: (row, pinned) => {
        void Haptics.selectionAsync().catch(() => undefined);
        setPinned(target(row), pinned).catch(fail(pinned ? "Could not pin" : "Could not unpin"));
      },
      archive: (row) => {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
        archive(target(row))
          .then(() =>
            overlay.toast({
              message: `Archived “${row.session.title || "Untitled chat"}”`,
              action: {
                label: "Undo",
                onPress: () => void unarchive(target(row)).catch(fail("Could not undo")),
              },
            }),
          )
          .catch(fail("Could not archive"));
      },
      markRead: (row) => {
        markRead(target(row)).catch(fail("Could not mark read"));
      },
      newChatIn: (row: ChatRow) =>
        navigation.navigate("NewChat", {
          workspaceId:
            row.workspace.kind === "worktree" && row.workspace.rootWorkspaceId
              ? row.workspace.rootWorkspaceId
              : row.workspace.id,
        }),
    };
  }, [navigation, overlay, setPinned, archive, unarchive, markRead]);

  const onRefresh = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    setRefreshing(true);
    refresh()
      .catch(() => undefined)
      .finally(() => setRefreshing(false));
  }, [refresh]);

  const pickFilter = (next: HomeFilter) => {
    if (next === filter) return;
    void Haptics.selectionAsync().catch(() => undefined);
    setFilter(next);
  };

  const markAllRead = () => {
    const rows = unreadRows(filterHome(full, "all", scope?.id));
    if (rows.length === 0) return;
    Promise.all(
      rows.map((row) => markRead({ workspaceId: row.workspace.id, sessionId: row.session.id })),
    )
      .then(() => {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(
          () => undefined,
        );
        overlay.toast({
          message: `Marked ${rows.length} ${rows.length === 1 ? "chat" : "chats"} read`,
          tone: "success",
        });
      })
      .catch((reason: unknown) =>
        overlay.toast({
          message: `Could not mark all read: ${reason instanceof Error ? reason.message : String(reason)}`,
          tone: "danger",
        }),
      );
  };

  const openScope = () =>
    scopeRef.current?.measureInWindow((x, y, width, height) =>
      overlay.openMenu(
        { x, y, width, height },
        [
          {
            items: [
              {
                id: "scope:all",
                label: "All projects",
                icon: "square.stack",
                selected: !scope,
                onPress: () => setProjectId(null),
              },
            ],
          },
          {
            items: projects.map((project) => ({
              id: `scope:${project.id}`,
              label: project.name,
              icon: "folder",
              selected: project.id === scope?.id,
              onPress: () => setProjectId(project.id),
            })),
          },
        ],
        "Show chats from",
      ),
    );

  const live = status.state === "live";
  const hostLine =
    live && state
      ? (homeSummary(counts.needsYou, counts.working) ?? "All quiet")
      : status.state === "connecting"
        ? state
          ? "Reconnecting…"
          : "Connecting…"
        : status.state === "revoked"
          ? "Key revoked"
          : stateAt
            ? `Offline · last update ${clockTime(stateAt)}`
            : "Offline";
  const dot = live
    ? counts.needsYou > 0
      ? palette.warning
      : palette.success
    : status.state === "connecting"
      ? palette.statusNeutral
      : palette.danger;
  const title = pairing?.hostName ?? "Pegasus";
  const unreadInScope = chipCounts.unread;

  const header = (
    <View>
      <PageTitle
        detail={
          <Pressable
            accessibilityHint="Opens Settings"
            accessibilityLabel={`${title}, ${live ? "connected" : hostLine}${live ? `, ${hostLine}` : ""}`}
            accessibilityRole="button"
            hitSlop={8}
            onPress={() => navigation.navigate("Settings")}
            style={({ pressed }) => [styles.host, pressed ? styles.pressed : null]}
          >
            <View style={[styles.liveDot, { backgroundColor: dot }]} />
            <Text
              maxFontSizeMultiplier={maxFontScale.chrome}
              numberOfLines={2}
              style={[
                text.footnote,
                styles.flexShrink,
                {
                  lineHeight: scaledLineHeight(
                    text.footnote.lineHeight,
                    Math.min(fontScale, maxFontScale.chrome),
                  ),
                  color: palette.textMuted,
                },
              ]}
            >
              {live ? "Connected · " : ""}
              {hostLine}
            </Text>
            <Icon color={palette.textSoft} name="chevron.right" size={10} weight="semibold" />
          </Pressable>
        }
        title={title}
      />
      <View style={[styles.search, { backgroundColor: palette.overlayHover }]}>
        <Icon color={palette.textSoft} name="magnifyingglass" size={14} />
        <TextInput
          maxFontSizeMultiplier={maxFontScale.chrome}
          accessibilityLabel={scope ? `Search chats in ${scope.name}` : "Search chats"}
          autoCapitalize="none"
          autoCorrect={false}
          clearButtonMode="while-editing"
          onChangeText={setQuery}
          placeholder={scope ? `Search ${scope.name}` : "Search chats, steps and projects"}
          keyboardAppearance={scheme === "dark" ? "dark" : "light"}
          placeholderTextColor={palette.textSoft}
          returnKeyType="search"
          style={[
            text.body,
            styles.searchInput,
            {
              lineHeight: scaledLineHeight(text.body.lineHeight, fontScale),
              color: palette.textStrong,
            },
          ]}
          value={query}
        />
      </View>
      {state ? (
        <ScrollView
          contentContainerStyle={styles.chips}
          horizontal
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false}
        >
          <Chip
            label="All"
            onPress={() => pickFilter("all")}
            selected={!query && filter === "all"}
          />
          <Chip
            count={chipCounts.needsYou}
            disabled={Boolean(query)}
            icon="exclamationmark.circle.fill"
            label="Needs you"
            onPress={() => pickFilter("needs-you")}
            selected={!query && filter === "needs-you"}
          />
          <Chip
            count={chipCounts.unread}
            disabled={Boolean(query)}
            icon="circle.fill"
            label="Unread"
            onPress={() => pickFilter("unread")}
            selected={!query && filter === "unread"}
          />
          <Pressable
            accessibilityHint="Shows the chats of one project"
            accessibilityLabel={`Project: ${scope?.name ?? "all projects"}`}
            accessibilityRole="button"
            hitSlop={6}
            onPress={openScope}
            ref={scopeRef}
            style={({ pressed }) => [
              styles.scope,
              {
                backgroundColor: scope ? palette.accentTint : palette.surface,
                borderColor: scope ? palette.accentText : palette.borderDefault,
              },
              pressed ? styles.pressed : null,
            ]}
          >
            <Icon
              color={scope ? palette.accentText : palette.textMuted}
              name="folder"
              size={12}
              weight="semibold"
            />
            <Text
              maxFontSizeMultiplier={maxFontScale.chrome}
              style={[
                text.subheadline,
                styles.scopeText,
                {
                  color: scope ? palette.accentText : palette.text,
                  fontWeight: scope ? weight.semibold : weight.normal,
                },
              ]}
            >
              {scope?.name ?? "All projects"}
            </Text>
            <Icon
              color={scope ? palette.accentText : palette.textSoft}
              name="chevron.down"
              size={10}
              weight="semibold"
            />
          </Pressable>
          {scope ? (
            <Pressable
              accessibilityLabel="Show all projects"
              accessibilityRole="button"
              hitSlop={8}
              onPress={() => setProjectId(null)}
              style={styles.reset}
            >
              <Icon color={palette.textSoft} name="xmark.circle.fill" size={18} />
            </Pressable>
          ) : null}
        </ScrollView>
      ) : null}
      <ConnectionBanner lastUpdate={stateAt} />
      {!query && filter === "unread" && unreadInScope > 0 ? (
        <View style={styles.markAll}>
          <Pressable
            accessibilityRole="button"
            hitSlop={8}
            onPress={markAllRead}
            style={({ pressed }) => (pressed ? styles.pressed : null)}
          >
            <Text
              maxFontSizeMultiplier={maxFontScale.chrome}
              style={[text.footnote, { color: palette.accentText, fontWeight: weight.semibold }]}
            >
              Mark all read
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );

  const empty = !state ? (
    status.state === "connecting" ? (
      <View accessible accessibilityLabel="Loading chats" style={styles.skeletons}>
        {[0, 1, 2, 3, 4].map((index) => (
          <View key={index} style={styles.skeletonRow}>
            <Skeleton width={8} height={8} rounded={4} />
            <View style={styles.skeletonText}>
              <Skeleton width="58%" height={14} />
              <Skeleton width="86%" height={11} />
            </View>
          </View>
        ))}
      </View>
    ) : (
      <EmptyState
        icon="wifi.exclamationmark"
        title="Can't reach your PC"
        message="Check that Pegasus is open on the PC and Tailscale is on for both devices."
        action={<Button label="Retry now" onPress={onRefresh} variant="secondary" />}
      />
    )
  ) : query ? (
    <EmptyState
      icon="magnifyingglass"
      title="No matches"
      message={`Nothing ${scope ? `in ${scope.name}` : "on this PC"} matches “${query.trim()}”. Search looks at titles, steps, previews and project names.`}
      {...(scope
        ? {
            action: (
              <Button
                label="Search all projects"
                onPress={() => setProjectId(null)}
                variant="secondary"
              />
            ),
          }
        : {})}
    />
  ) : filter === "needs-you" ? (
    <EmptyState
      icon="checkmark.circle"
      title="Nothing needs you"
      message={`No approvals, questions or failed runs${scope ? ` in ${scope.name}` : ""}. Running chats are under All.`}
      action={
        <Button label="Show all chats" onPress={() => setFilter("all")} variant="secondary" />
      }
    />
  ) : filter === "unread" ? (
    <EmptyState
      icon="checkmark.circle"
      title="You're all caught up"
      message={`Every finished chat${scope ? ` in ${scope.name}` : ""} has been read.`}
      action={
        <Button label="Show all chats" onPress={() => setFilter("all")} variant="secondary" />
      }
    />
  ) : (
    <EmptyState
      icon="folder.badge.plus"
      title="No projects yet"
      message="Add a project in Pegasus on the PC; it shows up here live."
    />
  );

  return (
    <View style={[styles.screen, { backgroundColor: palette.background }]}>
      <GlassHeader onHeight={setHeaderHeight}>
        <TopBar
          glass
          collapsedTitle={title}
          leading={
            <BarButton
              accessibilityLabel="Settings"
              icon="gearshape"
              onPress={() => navigation.navigate("Settings")}
            />
          }
          scrollY={scrollY}
          trailing={
            <BarButton
              accessibilityLabel="New chat"
              disabled={!state}
              icon="square.and.pencil"
              onPress={() =>
                navigation.navigate("NewChat", scope ? { workspaceId: scope.id } : undefined)
              }
              tone="primary"
            />
          }
        />
      </GlassHeader>
      <AnimatedLegendList
        ListEmptyComponent={empty}
        ListHeaderComponent={header}
        contentContainerStyle={{
          paddingTop: headerHeight,
          paddingBottom: insets.bottom + spacing.xxl,
        }}
        scrollIndicatorInsets={{ top: headerHeight }}
        data={items}
        estimatedItemSize={80}
        extraData={nowMs}
        getItemType={(item) => item.kind}
        itemLayoutAnimation={ROW_LAYOUT}
        keyExtractor={(item) => item.key}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        onScroll={(event) => {
          scrollY.value = event.nativeEvent.contentOffset.y;
        }}
        recycleItems
        refreshControl={
          <RefreshControl
            onRefresh={onRefresh}
            progressViewOffset={headerHeight}
            refreshing={refreshing}
            tintColor={palette.textMuted}
          />
        }
        renderItem={({ item, index }) => {
          if (item.kind === "header") {
            return (
              <View style={styles.header}>
                {item.workspaceId ? (
                  <Icon color={palette.textSoft} name="folder" size={12} />
                ) : item.icon ? (
                  <Icon
                    color={item.tint ? palette[item.tint] : palette.textSoft}
                    name={item.icon}
                    size={12}
                  />
                ) : null}
                <Text
                  maxFontSizeMultiplier={maxFontScale.chrome}
                  accessibilityRole="header"
                  numberOfLines={2}
                  style={[
                    text.footnote,
                    styles.headerText,
                    {
                      lineHeight: scaledLineHeight(text.footnote.lineHeight, fontScale),
                      color: palette.textMuted,
                    },
                  ]}
                >
                  {item.title}
                </Text>
                {item.count > 0 ? (
                  <Text
                    maxFontSizeMultiplier={maxFontScale.chrome}
                    style={[text.caption, styles.count, { color: palette.textSoft }]}
                  >
                    {item.count}
                  </Text>
                ) : null}
                {item.workspaceId ? (
                  <Pressable
                    accessibilityLabel={`New chat in ${item.title}`}
                    accessibilityRole="button"
                    hitSlop={6}
                    onPress={() =>
                      navigation.navigate("NewChat", { workspaceId: item.workspaceId })
                    }
                    style={({ pressed }) => [
                      styles.headerAction,
                      pressed ? { backgroundColor: palette.overlayActive } : null,
                    ]}
                  >
                    <Icon color={palette.textMuted} name="plus" size={14} weight="semibold" />
                  </Pressable>
                ) : null}
              </View>
            );
          }
          if (item.kind === "placeholder") {
            return (
              <Pressable
                accessibilityLabel={`No chats in ${item.projectName}. Start one.`}
                accessibilityRole="button"
                onPress={() => navigation.navigate("NewChat", { workspaceId: item.workspaceId })}
                style={({ pressed }) => [
                  styles.placeholder,
                  {
                    borderColor: palette.borderHeavy,
                    backgroundColor: pressed ? palette.overlayHover : "transparent",
                  },
                ]}
              >
                <Icon color={palette.textSoft} name="plus.bubble" size={15} />
                <Text
                  maxFontSizeMultiplier={maxFontScale.chrome}
                  style={[text.footnote, { color: palette.textMuted }]}
                >
                  No chats yet ·{" "}
                  <Text
                    maxFontSizeMultiplier={maxFontScale.chrome}
                    style={{ color: palette.accentText, fontWeight: weight.semibold }}
                  >
                    Start one
                  </Text>
                </Text>
              </Pressable>
            );
          }
          if (item.kind === "more") {
            return (
              <ShowMoreRow
                hidden={item.hidden}
                onPress={() => setExpanded((current) => new Set([...current, item.sectionKey]))}
              />
            );
          }
          const config = sessionConfigOf(item.row.session);
          return (
            <ChatListRow
              actions={actions}
              first={items[index - 1]?.kind !== "chat"}
              last={items[index + 1]?.kind !== "chat"}
              model={modelName(config.modelId, models)}
              nowMs={nowMs}
              row={item.row}
              showProject={item.showProject && !scope}
            />
          );
        }}
        scrollEventThrottle={16}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  host: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "flex-start",
    gap: spacing.sm2,
    alignSelf: "flex-start",
  },
  pressed: { opacity: 0.6 },
  flexShrink: { flexShrink: 1 },
  liveDot: { width: 7, height: 7, borderRadius: 4 },
  search: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    marginHorizontal: spacing.md,
    marginTop: spacing.xs,
    paddingHorizontal: spacing.md,
    minHeight: hitSize.min - 4,
    borderRadius: radius.md,
  },
  searchInput: { flex: 1, paddingVertical: spacing.sm },
  chips: {
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
    paddingBottom: spacing.xs,
    alignItems: "center",
  },
  scope: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm2,
    minHeight: hitSize.compact,
    maxWidth: 200,
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  scopeText: { flexShrink: 1 },
  reset: {
    width: hitSize.compact,
    height: hitSize.compact,
    alignItems: "center",
    justifyContent: "center",
  },
  markAll: { alignItems: "flex-end", paddingHorizontal: spacing.xl, paddingTop: spacing.sm },
  skeletons: { gap: spacing.xl, paddingHorizontal: spacing.xl, paddingTop: spacing.xl },
  skeletonRow: { flexDirection: "row", alignItems: "center", gap: spacing.lg },
  skeletonText: { flex: 1, gap: spacing.sm },
  header: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: spacing.sm2,
    paddingLeft: spacing.xl,
    paddingRight: spacing.md + spacing.xs,
    paddingTop: spacing.lg2,
    paddingBottom: spacing.sm,
    minHeight: hitSize.compact + spacing.lg2,
  },
  headerText: { flexShrink: 1, fontWeight: weight.semibold },
  count: { fontVariant: ["tabular-nums"] },
  headerAction: {
    marginLeft: "auto",
    width: hitSize.compact,
    height: hitSize.compact,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
  placeholder: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    marginHorizontal: spacing.md,
    paddingHorizontal: spacing.lg,
    minHeight: hitSize.min + 8,
    borderRadius: radius.float,
    borderWidth: 1,
    borderStyle: "dashed",
  },
});
