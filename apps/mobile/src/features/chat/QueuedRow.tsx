import { StyleSheet, Text, View } from "react-native";
import type { QueuedComposerMessage } from "../../api/types";
import { Icon, PressableScale, type IconName } from "../../ui";
import { hitSize, maxFontScale, radius, spacing, text, usePalette } from "../../theme";
export function QueuedRow({
  message,
  disabled,
  onSteer,
  onEdit,
  onRemove,
}: {
  readonly message: QueuedComposerMessage;
  readonly disabled: boolean;
  readonly onSteer: () => void;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const palette = usePalette();
  const iconButton = (icon: IconName, label: string, onPress: () => void, hint?: string) => (
    <PressableScale
      accessibilityHint={hint}
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      pressedStyle={{ backgroundColor: palette.overlayActive }}
      style={styles.round}
    >
      <Icon name={icon} color={palette.textMuted} size={13} />
    </PressableScale>
  );
  return (
    <View style={[styles.queuedRow, { borderTopColor: palette.borderDefault }]}>
      <View style={styles.queuedMessage}>
        <Icon
          color={palette.textSoft}
          name={message.mode === "steer" ? "arrow.turn.down.right" : "clock"}
          size={12}
        />
        <Text
          maxFontSizeMultiplier={maxFontScale.chrome}
          style={[text.subheadline, styles.flex, { color: palette.text }]}
        >
          {message.text || "Attachment"}
        </Text>
      </View>
      <View style={styles.queuedActions}>
        {message.mode !== "steer" ? (
          <PressableScale
            accessibilityHint="Sends it into the running turn now"
            accessibilityLabel="Steer now"
            accessibilityRole="button"
            accessibilityState={{ disabled }}
            disabled={disabled}
            onPress={onSteer}
            style={styles.queuedAction}
          >
            <Text
              maxFontSizeMultiplier={maxFontScale.chrome}
              style={[
                text.subheadline,
                styles.semibold,
                { color: disabled ? palette.textSoft : palette.accentText },
              ]}
            >
              Steer
            </Text>
          </PressableScale>
        ) : null}
        {iconButton("pencil", "Edit", onEdit, "Puts it back in the message field to change it")}
        {iconButton("xmark", "Remove from the queue", onRemove)}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  semibold: { fontWeight: "600" },
  round: {
    width: hitSize.min,
    height: hitSize.min,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
  queuedRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.xs,
    borderTopWidth: StyleSheet.hairlineWidth,
    minHeight: hitSize.min,
  },
  queuedMessage: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.xs,
    flex: 1,
    minWidth: 0,
  },
  queuedActions: { flexDirection: "row", alignItems: "center", gap: spacing.xs },
  queuedAction: { minHeight: hitSize.min, justifyContent: "center", paddingHorizontal: spacing.sm },
});
