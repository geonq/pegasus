import { StyleSheet, Text, View } from "react-native";
import { PressableScale, Icon } from "../../ui";
import { maxFontScale, hitSize, radius, spacing, text, usePalette } from "../../theme";

/**
 * T3's usage-limit recovery card, for a turn the provider refused for its limit: when the plan
 * resets and whether the PC will continue the turn on its own (its "Continue after limit"
 * scheduled task). Changing that from the phone needs a PC method, so the card only tells.
 */
export function LimitCard({
  provider,
  resets,
  resumesAt,
  onUsage,
}: {
  readonly provider: string | null;
  /** "resets in 43 min", or null when the provider reported no reset time. */
  readonly resets: string | null;
  /** When the PC will continue this chat by itself (local time), or null. */
  readonly resumesAt: string | null;
  readonly onUsage: () => void;
}) {
  const palette = usePalette();
  const lead = provider ? `${provider} usage limit reached.` : "Usage limit reached.";
  const line = resumesAt
    ? `The PC continues this chat at ${resumesAt}.`
    : resets
      ? `The plan ${resets}. Send a message then to continue.`
      : "The provider did not say when it resets. Try again later.";
  return (
    <View
      accessibilityRole="alert"
      style={[
        styles.card,
        { borderColor: palette.warningTint, backgroundColor: palette.surfaceElevated },
      ]}
    >
      <Icon color={palette.warningText} name="hourglass" size={15} />
      <View style={styles.body}>
        <Text
          maxFontSizeMultiplier={maxFontScale.chrome}
          style={[text.subheadline, styles.semibold, { color: palette.textStrong }]}
        >
          {lead}
        </Text>
        <Text
          maxFontSizeMultiplier={maxFontScale.chrome}
          style={[text.footnote, { color: palette.textMuted }]}
        >
          {line}
        </Text>
        <PressableScale
          accessibilityRole="button"
          hitSlop={{ left: 8, right: 8 }}
          onPress={onUsage}
          style={styles.action}
        >
          <Text
            maxFontSizeMultiplier={maxFontScale.chrome}
            style={[text.footnote, styles.semibold, { color: palette.accentText }]}
          >
            See usage
          </Text>
        </PressableScale>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    flexDirection: "row",
    gap: spacing.md,
    padding: spacing.md,
    paddingBottom: 0,
    borderRadius: radius.md,
    borderWidth: 1,
  },
  body: { flex: 1, gap: spacing.xxs },
  semibold: { fontWeight: "600" },
  action: { minHeight: hitSize.min, justifyContent: "center", alignSelf: "flex-start" },
});
