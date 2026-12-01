import * as Haptics from "expo-haptics";
import * as Updates from "expo-updates";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { maxFontScale, hitSize, radius, spacing, text, usePalette } from "../../theme";
import { GlassCard, Icon } from "../../ui";
import { shouldCheck } from "./update-check";

/**
 * The check time at which the current download error happened, so Settings can tell a stale error
 * from a current one (update-status.ts). Tracked here, where it is always mounted; nothing else
 * re-renders when it changes.
 */
let errorAtCheck: number | null = null;
const errorListeners = new Set<() => void>();
const setErrorAtCheck = (next: number | null) => {
  if (next === errorAtCheck) return;
  errorAtCheck = next;
  for (const listener of errorListeners) listener();
};
export function useDownloadErrorAtCheck(): number | null {
  return useSyncExternalStore(
    (listener) => {
      errorListeners.add(listener);
      return () => void errorListeners.delete(listener);
    },
    () => errorAtCheck,
  );
}

/**
 * Over-the-air updates from the PC (see scripts/publish-update.mjs). expo-updates checks on launch
 * by itself; this also checks on every return to the foreground, downloads in the background and,
 * once an update is ready, offers a restart. Ignoring it is fine: the update starts next launch.
 */
export function UpdatePrompt() {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const { isUpdatePending, downloadError, isDownloading, lastCheckForUpdateTimeSinceRestart } =
    Updates.useUpdates();
  const [dismissed, setDismissed] = useState(false);
  const lastCheck = useRef(Date.now());
  const pendingRef = useRef(isUpdatePending);
  pendingRef.current = isUpdatePending;

  const lastCheckAt = lastCheckForUpdateTimeSinceRestart?.getTime() ?? null;
  const wasDownloading = useRef(false);
  useEffect(() => {
    if (!downloadError) setErrorAtCheck(null);
    else if (isDownloading && !wasDownloading.current) setErrorAtCheck(lastCheckAt ?? 0);
    else setErrorAtCheck(errorAtCheck ?? lastCheckAt ?? 0);
    wasDownloading.current = isDownloading;
  }, [lastCheckAt, downloadError, isDownloading]);

  useEffect(() => {
    // Dev builds load JS from Metro and have no update server to ask.
    if (!Updates.isEnabled || __DEV__) return;
    const sub = AppState.addEventListener("change", (state) => {
      // An update already waiting needs no second download; it starts on the next launch.
      if (state !== "active" || pendingRef.current || !shouldCheck(lastCheck.current, Date.now()))
        return;
      lastCheck.current = Date.now();
      Updates.checkForUpdateAsync()
        .then((r) => (r.isAvailable ? Updates.fetchUpdateAsync() : undefined))
        // Offline or the PC is asleep: the next foreground tries again.
        .catch(() => undefined);
    });
    return () => sub.remove();
  }, []);

  if (!isUpdatePending || dismissed) return null;
  return (
    <View pointerEvents="box-none" style={[styles.wrap, { bottom: insets.bottom + spacing.md }]}>
      <GlassCard style={styles.card}>
        <View accessibilityRole="summary" accessibilityLiveRegion="polite" style={styles.row}>
          <Icon color={palette.accentText} name="arrow.down.circle.fill" size={18} />
          <View style={styles.line}>
            <Text
              maxFontSizeMultiplier={maxFontScale.chrome}
              style={[text.subheadline, styles.strong, { color: palette.textStrong }]}
            >
              Update ready
            </Text>
            <Text
              maxFontSizeMultiplier={maxFontScale.chrome}
              style={[text.caption, { color: palette.textMuted }]}
            >
              Restart to use the new version
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Later"
            hitSlop={8}
            onPress={() => setDismissed(true)}
            style={styles.action}
          >
            <Text
              maxFontSizeMultiplier={maxFontScale.chrome}
              style={[text.subheadline, { color: palette.textMuted }]}
            >
              Later
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Restart to update"
            hitSlop={8}
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
              Updates.reloadAsync().catch(() => setDismissed(true));
            }}
            style={styles.action}
          >
            <Text
              maxFontSizeMultiplier={maxFontScale.chrome}
              style={[text.subheadline, styles.strong, { color: palette.accentText }]}
            >
              Restart
            </Text>
          </Pressable>
        </View>
      </GlassCard>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: "absolute", left: spacing.lg, right: spacing.lg },
  card: { borderRadius: radius.md2, paddingVertical: spacing.xs, paddingHorizontal: spacing.lg },
  row: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  line: { flex: 1 },
  action: { minHeight: hitSize.min, justifyContent: "center", paddingHorizontal: spacing.xs },
  strong: { fontWeight: "600" },
});
