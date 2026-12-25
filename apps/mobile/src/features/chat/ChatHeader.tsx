import { StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { scaledLineHeight } from "../../ui/accessibility-layout";
import { Icon, PressableScale, Spinner, StatusDot, type DotStatus, type OrbState } from "../../ui";
import { maxFontScale, radius, spacing, text, usePalette } from "../../theme";

export type ChatStatus = "working" | "waiting" | "failed" | "idle" | "offline";

const DOTS: Record<ChatStatus, DotStatus> = {
  working: "running",
  waiting: "waiting",
  failed: "failed",
  idle: "idle",
  offline: "offline",
};

/** The top bar's title: the chat's title over its status mark, project and model. */
export function ChatTitle({
  title,
  subtitle,
  status,
  activity = "solving",
}: {
  readonly title: string;
  readonly subtitle: string;
  readonly status: ChatStatus;
  /** The running chat's orb, as the desktop header picks it from the transcript. */
  readonly activity?: OrbState;
}) {
  const palette = usePalette();
  const { fontScale } = useWindowDimensions();
  const label =
    status === "working"
      ? "Working"
      : status === "waiting"
        ? "Needs you"
        : status === "failed"
          ? "Stopped with an error"
          : status === "offline"
            ? "Offline"
            : "";
  return (
    <View
      accessibilityLabel={[title, label, subtitle].filter(Boolean).join(", ")}
      accessibilityRole="header"
      accessible
      style={styles.title}
    >
      <Text
        maxFontSizeMultiplier={maxFontScale.chrome}
        numberOfLines={1}
        style={[
          text.headline,
          {
            lineHeight: scaledLineHeight(
              text.headline.lineHeight,
              Math.min(fontScale, maxFontScale.chrome),
            ),
            color: palette.textStrong,
          },
        ]}
      >
        {title}
      </Text>
      <View style={[styles.subtitle]}>
        {status !== "idle" ? <StatusDot orb={activity} size={6} status={DOTS[status]} /> : null}
        <Text
          maxFontSizeMultiplier={maxFontScale.chrome}
          numberOfLines={1}
          style={[
            text.caption,
            styles.subtitleText,
            {
              lineHeight: scaledLineHeight(
                text.caption.lineHeight,
                Math.min(fontScale, maxFontScale.chrome),
              ),
              color: palette.textMuted,
            },
          ]}
        >
          {label ? `${label} · ` : ""}
          {subtitle}
        </Text>
      </View>
    </View>
  );
}

export function ChatBanner({
  tone,
  line,
  onRetry,
}: {
  readonly tone: "warning" | "quiet";
  readonly line: string;
  readonly onRetry: () => void;
}) {
  const palette = usePalette();
  const warning = tone === "warning";
  return (
    <PressableScale
      accessibilityHint={warning ? "Tries to reconnect now" : undefined}
      accessibilityLiveRegion="polite"
      disabled={!warning}
      onPress={onRetry}
      style={[styles.banner, { backgroundColor: warning ? palette.warningTint : palette.surface }]}
    >
      {warning ? (
        <Icon name="wifi.exclamationmark" color={palette.warningText} size={14} />
      ) : (
        <Spinner color={palette.textMuted} size={12} />
      )}
      <Text
        maxFontSizeMultiplier={maxFontScale.chrome}
        style={[
          text.footnote,
          styles.flex,
          { color: warning ? palette.warningText : palette.textMuted },
        ]}
      >
        {line}
      </Text>
      {warning ? (
        <Text
          maxFontSizeMultiplier={maxFontScale.chrome}
          style={[text.footnote, styles.semibold, { color: palette.warningText }]}
        >
          Try again
        </Text>
      ) : null}
    </PressableScale>
  );
}

const styles = StyleSheet.create({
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
  title: { alignItems: "center", maxWidth: "100%" },
  subtitle: { flexDirection: "row", alignItems: "center", gap: spacing.xs, maxWidth: "100%" },
  subtitleText: { flexShrink: 1 },
});
