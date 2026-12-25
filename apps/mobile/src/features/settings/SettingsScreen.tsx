import * as Haptics from "expo-haptics";
import * as Updates from "expo-updates";
import { shortAddress } from "../home/home-text";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { useSharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { modelLabel, modelMenu, runtimeModels } from "../../api/model-choices";
import { accountsByFullest } from "../../api/usage";
import type { AccountLimits } from "../../api/types";
import { usePegasus, usePegasusStore } from "../../state/PegasusProvider";
import { useDownloadErrorAtCheck } from "../updates/UpdatePrompt";
import { maxFontScale, spacing, text, usePalette } from "../../theme";
import {
  Badge,
  Button,
  Icon,
  ListGroup,
  ListRow,
  PageTitle,
  ProviderIcon,
  SectionHeader,
  Skeleton,
  Spinner,
  Surface,
  GlassHeader,
  TopBar,
  useTopBarHeight,
  useOverlay,
  type Tone,
} from "../../ui";
import {
  compactCount,
  defaultModel,
  settingsWorkspaceId,
  thinkingLabel,
  thinkingLevelsFor,
  totalTokens,
  type ClaudeSlot,
  type RuntimeSnapshot,
  type StateWithRuntime,
  type ThinkingLevel,
  type UsageReport,
} from "./settings-api";
import { AccountCard } from "./UsageParts";
import { isDownloadErrorCurrent, runningVersion, updateStatusLabel } from "./update-status";

function message(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/**
 * Settings, grouped like T3's settings index (SettingsRouteScreen.tsx:241-330) and Orca's menu:
 * the paired PC and its connection (with Reconnect now when it is not live), the PC's default model
 * and effort, plan usage, the app and its over-the-air updates (Orca's app-update rows), and
 * unpairing. Model changes go to the PC (setDefaultModel, setDefaultThinkingLevel), which then
 * streams the new state back.
 */
export default function SettingsScreen() {
  const palette = usePalette();
  const pairing = usePegasus((v) => v.pairing);
  const status = usePegasus((v) => v.status);
  const state = usePegasus((v) => v.state);
  const store = usePegasusStore();
  const { forget, refresh } = store;
  const downloadErrorAtCheck = useDownloadErrorAtCheck();
  const overlay = useOverlay();
  const insets = useSafeAreaInsets();
  const [headerHeight, setHeaderHeight] = useState(useTopBarHeight());
  const scrollY = useSharedValue(0);
  const client = useMemo(
    () => ({
      invoke: <T,>(method: string, ...args: readonly unknown[]) => store.call<T>(method, args),
    }),
    [store],
  );
  const workspaceId = settingsWorkspaceId(state);
  const [loadedRuntime, setLoadedRuntime] = useState<RuntimeSnapshot | undefined>(undefined);
  const runtime =
    (workspaceId
      ? (state as StateWithRuntime | null)?.runtimeByWorkspace?.[workspaceId]
      : undefined) ?? loadedRuntime;
  const [pcVersion, setPcVersion] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<readonly AccountLimits[] | null>(null);
  const [report, setReport] = useState<UsageReport | null>(null);
  const [slots, setSlots] = useState<readonly ClaudeSlot[] | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [now] = useState(() => Date.now());

  useEffect(() => {
    if (!client) return;
    let live = true;
    client
      .invoke<string>("getAppVersion")
      .then((value) => live && setPcVersion(value))
      .catch(() => undefined);
    client
      .invoke<readonly AccountLimits[]>("getAccountLimits")
      .then((value) => live && setAccounts(accountsByFullest(value)))
      .catch((reason: unknown) => live && setUsageError(message(reason)));
    client
      .invoke<UsageReport>("getUsageReport")
      .then((value) => live && setReport(value))
      .catch(() => undefined);
    client
      .invoke<readonly ClaudeSlot[]>("getClaudeSlots")
      .then((value) => live && setSlots(value))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [client]);

  // The PC loads a workspace's runtime (models, defaults) on demand; ask once if it is not in state.
  const hasRuntime = Boolean(runtime);
  useEffect(() => {
    if (!client || !workspaceId || hasRuntime) return;
    let live = true;
    client
      .invoke<StateWithRuntime>("loadWorkspaceRuntime", workspaceId)
      .then((next) => live && setLoadedRuntime(next.runtimeByWorkspace?.[workspaceId]))
      .catch((reason: unknown) => live && setModelError(message(reason)));
    return () => {
      live = false;
    };
  }, [client, workspaceId, hasRuntime]);

  const apply = useCallback(
    async (method: "setDefaultModel" | "setDefaultThinkingLevel", ...args: readonly unknown[]) => {
      if (!client || !workspaceId) return;
      setSaving(true);
      setModelError(null);
      try {
        const next = await client.invoke<StateWithRuntime>(method, workspaceId, ...args);
        setLoadedRuntime(next.runtimeByWorkspace?.[workspaceId]);
      } catch (reason) {
        setModelError(message(reason));
      } finally {
        setSaving(false);
      }
    },
    [client, workspaceId],
  );

  const models = useMemo(() => runtimeModels(runtime), [runtime]);
  const current = (runtime && defaultModel({ ...runtime, models })) ?? defaultModel(runtime);
  const levels = thinkingLevelsFor(current);
  const currentLevel = runtime?.settings.defaultThinkingLevel;

  const modelSections = modelMenu(
    models,
    current ?? {},
    (model) => void apply("setDefaultModel", model.providerId, model.modelId),
  );
  const levelMenu = [
    {
      items: levels.map((level: ThinkingLevel) => ({
        id: `level:${level}`,
        label: thinkingLabel(level),
        selected: level === currentLevel,
        onPress: () => {
          if (level !== currentLevel) void apply("setDefaultThinkingLevel", level);
        },
      })),
    },
  ];

  const unpair = () =>
    void overlay
      .confirm({
        title: "Unpair this phone?",
        message: `It stops following ${pairing?.hostName ?? "your PC"}. To use it again, scan the pairing code on the PC.`,
        confirmLabel: "Unpair",
        destructive: true,
      })
      .then((ok) => {
        if (ok) void forget();
      });

  const connection: { label: string; tone: Tone; detail?: string } =
    status.state === "live"
      ? { label: "Connected", tone: "success" }
      : status.state === "connecting"
        ? { label: "Connecting", tone: "neutral" }
        : status.state === "retrying"
          ? {
              label: `Retrying in ${Math.ceil(status.inMs / 1000)} s`,
              tone: "warning",
              detail: status.reason,
            }
          : { label: "Key revoked", tone: "danger", detail: status.reason };

  const signedInSlots = slots?.filter((slot) => slot.signedIn) ?? [];
  const running = runningVersion({
    createdAt: Updates.createdAt,
    embedded: Updates.isEmbeddedLaunch,
    runtimeVersion: Updates.runtimeVersion,
  });
  const {
    isUpdatePending,
    isUpdateAvailable,
    isChecking,
    isDownloading,
    checkError: updateCheckError,
    downloadError,
    downloadedUpdate,
    lastCheckForUpdateTimeSinceRestart,
  } = Updates.useUpdates();
  const [checkError, setCheckError] = useState<string | null>(null);
  const updatesOn = Updates.isEnabled && !__DEV__;
  const lastCheckAt = lastCheckForUpdateTimeSinceRestart?.getTime() ?? null;
  const downloadErrorCurrent = isDownloadErrorCurrent({
    downloadError: Boolean(downloadError),
    downloadErrorAtCheck,
    lastCheckAt,
    checking: isChecking,
    checkError: Boolean(updateCheckError || checkError),
  });
  const checkNow = () => {
    setCheckError(null);
    Updates.checkForUpdateAsync()
      .then((result) => (result.isAvailable ? Updates.fetchUpdateAsync() : undefined))
      .catch((reason: unknown) => setCheckError(message(reason)));
  };
  const updateDetail = updateStatusLabel({
    enabled: updatesOn,
    pending: isUpdatePending,
    downloaded: Boolean(downloadedUpdate),
    checking: isChecking,
    downloading: isDownloading,
    downloadError: downloadErrorCurrent,
    downloadErrorAtCheck,
    lastCheckAt,
    checkError: Boolean(updateCheckError || checkError),
    available: isUpdateAvailable,
    checked: Boolean(lastCheckForUpdateTimeSinceRestart),
  });

  return (
    <View style={[styles.screen, { backgroundColor: palette.background }]}>
      <GlassHeader onHeight={setHeaderHeight}>
        <TopBar back collapsedTitle="Settings" glass scrollY={scrollY} />
      </GlassHeader>
      <ScrollView
        contentContainerStyle={[
          styles.content,
          { paddingTop: headerHeight, paddingBottom: insets.bottom + spacing.xxl },
        ]}
        scrollIndicatorInsets={{ top: headerHeight }}
        onScroll={(event) => {
          scrollY.value = event.nativeEvent.contentOffset.y;
        }}
        scrollEventThrottle={16}
      >
        <PageTitle title="Settings" />
        <ListGroup title="Your PC" {...(connection.detail ? { footer: connection.detail } : {})}>
          <ListRow
            label={pairing?.hostName ?? "Not paired"}
            leading={<Icon name="desktopcomputer" color={palette.textMuted} />}
            trailing={<Badge label={connection.label} tone={connection.tone} />}
          />
          <ListRow
            label="Address"
            detail={pairing ? shortAddress(pairing.url) : "—"}
            leading={<Icon name="network" color={palette.textMuted} />}
          />
          {pcVersion ? (
            <ListRow
              label="Pegasus on the PC"
              detail={pcVersion}
              leading={<Icon name="shippingbox" color={palette.textMuted} />}
            />
          ) : null}
          {status.state === "retrying" || status.state === "connecting" ? (
            <ListRow
              accessibilityHint="Connects to the PC now instead of waiting for the next try"
              label="Reconnect now"
              leading={<Icon name="arrow.clockwise" color={palette.accentText} />}
              onPress={() => {
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
                refresh().catch(() => undefined);
              }}
              tone="accent"
            />
          ) : null}
        </ListGroup>

        <ListGroup
          title="New chats"
          footer={modelError ?? "What the PC starts new chats with. The PC's Settings change too."}
        >
          {runtime && models.length > 0 && !saving ? (
            <ListRow
              label="Default model"
              detail={current?.label ?? "Not set"}
              leading={
                current ? (
                  <ProviderIcon
                    color={palette.textMuted}
                    modelId={current.modelId}
                    providerId={current.providerId}
                  />
                ) : (
                  <Icon name="cpu" color={palette.textMuted} />
                )
              }
              menu={modelSections}
              menuTitle="Default model"
            />
          ) : (
            <ListRow
              label="Default model"
              detail={saving ? "Saving…" : runtime ? "No models signed in" : "Loading…"}
              disabled
              leading={<Icon name="cpu" color={palette.textMuted} />}
            />
          )}
          {levels.length > 0 ? (
            saving ? (
              <ListRow
                label="Thinking level"
                detail="Saving…"
                disabled
                leading={<Icon name="brain" color={palette.textMuted} />}
              />
            ) : (
              <ListRow
                label="Thinking level"
                detail={currentLevel ? thinkingLabel(currentLevel) : "Model default"}
                leading={<Icon name="brain" color={palette.textMuted} />}
                menu={levelMenu}
                menuTitle="Thinking level"
              />
            )
          ) : null}
        </ListGroup>

        <View style={styles.block}>
          <SectionHeader title="Plan limits" />
          {usageError ? (
            <Text
              maxFontSizeMultiplier={maxFontScale.chrome}
              accessibilityRole="alert"
              style={[text.subheadline, styles.inset, { color: palette.dangerText }]}
            >
              {usageError}
            </Text>
          ) : accounts === null ? (
            <Surface tone="float">
              <View accessible accessibilityLabel="Loading plan limits" style={styles.skeleton}>
                <Skeleton width="40%" height={17} />
                <Skeleton height={6} />
              </View>
            </Surface>
          ) : accounts.length === 0 ? (
            <Text
              maxFontSizeMultiplier={maxFontScale.chrome}
              style={[text.subheadline, styles.inset, { color: palette.textMuted }]}
            >
              No signed-in account reports plan limits.
            </Text>
          ) : (
            accounts.map((account) => <AccountCard key={account.id} account={account} now={now} />)
          )}
        </View>

        {report ? (
          <ListGroup title="All chats on the PC">
            <ListRow label="Tokens" detail={compactCount(totalTokens(report.totals))} />
            <ListRow label="Chats" detail={String(report.sessions)} />
            {report.totals.apiCost !== undefined ? (
              <ListRow label="At API prices" detail={`$${report.totals.apiCost.toFixed(2)}`} />
            ) : null}
            {report.models[0] ? (
              <ListRow
                label="Most used model"
                // why: usage keys are "provider/model-id", and the id itself may contain slashes.
                detail={modelLabel(
                  report.models[0].key.replace(/^[^/]*\//, ""),
                  report.models[0].label,
                )}
              />
            ) : null}
          </ListGroup>
        ) : null}

        {signedInSlots.length > 0 ? (
          <ListGroup title="Claude sign-ins">
            {signedInSlots.map((slot) => (
              <ListRow
                key={slot.slot}
                label={slot.name ?? `Slot ${slot.slot}`}
                {...(slot.plan ? { trailing: <Badge label={slot.plan} /> } : {})}
              />
            ))}
          </ListGroup>
        ) : null}

        <ListGroup
          title="This iPhone"
          footer={
            checkError ??
            (downloadErrorCurrent ? downloadError?.message : undefined) ??
            updateCheckError?.message ??
            "Updates come from your PC over Tailscale and start the next time the app opens."
          }
        >
          <ListRow
            label="Pegasus for iPhone"
            detail={running.detail}
            description={running.description}
            leading={<Icon name="iphone" color={palette.textMuted} />}
          />
          {isUpdatePending ? (
            <ListRow
              accessibilityHint="Restarts the app on the new version"
              description="A new version is downloaded."
              label="Restart to update"
              leading={<Icon name="arrow.down.circle.fill" color={palette.accentText} />}
              onPress={() => {
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
                Updates.reloadAsync().catch((reason: unknown) => setCheckError(message(reason)));
              }}
              tone="accent"
            />
          ) : (
            <ListRow
              detail={updateDetail}
              disabled={!updatesOn || isChecking || isDownloading}
              label="Check for update"
              leading={<Icon name="arrow.triangle.2.circlepath" color={palette.textMuted} />}
              trailing={
                isChecking || isDownloading ? (
                  <Spinner color={palette.textMuted} size={12} />
                ) : undefined
              }
              {...(updatesOn ? { onPress: checkNow } : {})}
            />
          )}
        </ListGroup>

        <Button
          label="Unpair this phone"
          variant="destructive"
          onPress={unpair}
          disabled={!pairing}
        />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: spacing.md, gap: spacing.xl },
  block: { gap: spacing.sm },
  inset: { paddingHorizontal: spacing.lg },
  skeleton: { gap: spacing.sm },
});
