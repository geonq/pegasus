import { StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { scaledLineHeight } from "../../ui/accessibility-layout";
import { StatusDot, type DotStatus, type OrbState } from "../../ui";
import { maxFontScale, spacing, text, usePalette } from "../../theme";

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
        numberOfLines={2}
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
          numberOfLines={2}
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

const styles = StyleSheet.create({
  title: { alignItems: "center", maxWidth: "100%" },
  subtitle: { flexDirection: "row", alignItems: "center", gap: spacing.xs, maxWidth: "100%" },
  subtitleText: { flexShrink: 1 },
});
