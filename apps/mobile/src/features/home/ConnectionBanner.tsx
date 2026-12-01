import { Pressable, StyleSheet, Text, View } from "react-native";
import type { StreamStatus } from "../../api/link";
import { usePegasus, usePegasusStore } from "../../state/PegasusProvider";
import { maxFontScale, hitSize, radius, spacing, text, usePalette } from "../../theme";
import { Icon, Spinner, useOverlay } from "../../ui";
import { clockTime } from "./home-text";

/** What the banner says for a stream status, or null when the phone is live. */
export function connectionLine(
  status: StreamStatus,
  hostName: string,
  hasState: boolean,
): string | null {
  switch (status.state) {
    case "live":
      return null;
    case "connecting":
      return hasState ? `Reconnecting to ${hostName}…` : `Connecting to ${hostName}…`;
    case "retrying":
      return `${status.reason} Retrying in ${Math.max(1, Math.round(status.inMs / 1000))} s.`;
    case "revoked":
      return status.reason;
  }
}

/**
 * Above the chat list while the phone is not live, after T3's connection notice
 * (EnvironmentConnectionNotice.tsx:44-108): what is happening, that the list is the last update
 * and from when, and a way out (Retry now, or Pair again when the key was revoked).
 */
export function ConnectionBanner({ lastUpdate }: { readonly lastUpdate?: number | null }) {
  const palette = usePalette();
  const status = usePegasus((v) => v.status);
  const hostName = usePegasus((v) => v.pairing?.hostName);
  const state = usePegasus((v) => v.state);
  const { refresh, forget } = usePegasusStore();
  const { toast } = useOverlay();
  const line = connectionLine(status, hostName ?? "your PC", state !== null);
  if (!line) return null;
  const offline = status.state === "retrying" || status.state === "revoked";
  const action =
    status.state === "revoked"
      ? {
          label: "Pair again",
          run: () =>
            forget().catch((reason: unknown) =>
              toast({ message: `Could not unpair: ${String(reason)}`, tone: "danger" }),
            ),
        }
      : status.state === "retrying"
        ? { label: "Retry now", run: () => refresh().catch(() => undefined) }
        : null;
  const cached =
    state && offline
      ? lastUpdate
        ? ` Showing the last update, from ${clockTime(lastUpdate)}.`
        : " Showing the last update."
      : "";
  return (
    <View
      accessibilityRole="summary"
      accessibilityLiveRegion="polite"
      style={[
        styles.banner,
        {
          backgroundColor: offline ? palette.warningTint : palette.surface,
          borderColor: offline ? palette.warningTint : palette.borderDefault,
        },
      ]}
    >
      {offline ? (
        <Icon
          name={status.state === "revoked" ? "key.slash" : "wifi.slash"}
          color={palette.warningText}
          size={15}
        />
      ) : (
        <Spinner color={palette.textMuted} size={12} />
      )}
      <Text
        maxFontSizeMultiplier={maxFontScale.chrome}
        style={[
          text.footnote,
          styles.line,
          { color: offline ? palette.warningText : palette.textMuted },
        ]}
      >
        {line}
        {cached}
      </Text>
      {action ? (
        <Pressable
          accessibilityRole="button"
          hitSlop={10}
          onPress={action.run}
          style={({ pressed }) => [
            styles.action,
            { backgroundColor: palette.surfaceElevated, opacity: pressed ? 0.7 : 1 },
          ]}
        >
          <Text
            maxFontSizeMultiplier={maxFontScale.chrome}
            style={[text.footnote, styles.actionText, { color: palette.textStrong }]}
          >
            {action.label}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    marginHorizontal: spacing.md,
    marginTop: spacing.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md2,
    borderWidth: StyleSheet.hairlineWidth,
  },
  line: { flex: 1 },
  action: {
    minHeight: hitSize.compact,
    justifyContent: "center",
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
  },
  actionText: { fontWeight: "600" },
});
