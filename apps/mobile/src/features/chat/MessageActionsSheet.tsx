import { StyleSheet, Text, View } from "react-native";
import type { TranscriptMessage } from "../../api/types";
import { Icon, PressableScale, type IconName } from "../../ui";
import { hitSize, radius, spacing, text, usePalette } from "../../theme";

export interface MessageAction {
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
  readonly onPress: () => void;
}

/**
 * A message's long-press sheet (Orca's MobileNativeChatMessageActionsSheet): a quote of the
 * message, then Copy, and for the person's own prompts Edit and Send again.
 */
export function MessageActionsSheet({
  message,
  actions,
}: {
  readonly message: TranscriptMessage;
  readonly actions: readonly MessageAction[];
}) {
  const palette = usePalette();
  return (
    <View style={styles.body}>
      <Text
        numberOfLines={4}
        style={[
          text.subheadline,
          styles.quote,
          { color: palette.textMuted, borderLeftColor: palette.lineStrong },
        ]}
      >
        {message.text}
      </Text>
      <View style={[styles.group, { backgroundColor: palette.surface }]}>
        {actions.map((action, index) => (
          <PressableScale
            accessibilityRole="button"
            key={action.id}
            onPress={action.onPress}
            pressedStyle={{ backgroundColor: palette.overlayActive }}
            style={[
              styles.row,
              index > 0
                ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.line }
                : null,
            ]}
          >
            <Icon color={palette.text} name={action.icon} size={16} />
            <Text style={[text.callout, { color: palette.text }]}>{action.label}</Text>
          </PressableScale>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  body: { gap: spacing.md },
  quote: { borderLeftWidth: 2, paddingLeft: spacing.md },
  group: { borderRadius: radius.md, overflow: "hidden" },
  row: {
    minHeight: hitSize.min,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
  },
});
