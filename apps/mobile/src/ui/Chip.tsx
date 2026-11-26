import { StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { scaledLineHeight } from "./accessibility-layout";
import {
  hitSize,
  maxFontScale,
  radius,
  spacing,
  text,
  usePalette,
  weight,
  type Palette,
} from "../theme";
import { Icon, type IconName } from "./Icon";
import { PressableScale } from "./PressableScale";

export type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

function toneColors(palette: Palette, tone: Tone) {
  switch (tone) {
    case "neutral":
      return { fill: palette.surface, ink: palette.textMuted };
    case "accent":
      return { fill: palette.accentTint, ink: palette.accentText };
    case "success":
      return { fill: palette.successTint, ink: palette.successText };
    case "warning":
      return { fill: palette.warningTint, ink: palette.warningText };
    case "danger":
      return { fill: palette.dangerTint, ink: palette.dangerText };
  }
}

/** A small status label, e.g. "Live" or "90 %". Text plus tint, so it never relies on colour alone. */
export function Badge({
  label,
  tone = "neutral",
}: {
  readonly label: string;
  readonly tone?: Tone;
}) {
  const palette = usePalette();
  const { fontScale } = useWindowDimensions();
  const { fill, ink } = toneColors(palette, tone);
  return (
    <View style={[styles.badge, { backgroundColor: fill }]}>
      <Text
        maxFontSizeMultiplier={maxFontScale.chrome}
        style={[
          text.caption2,
          {
            lineHeight: scaledLineHeight(
              text.caption2.lineHeight,
              Math.min(fontScale, maxFontScale.chrome),
            ),
            color: ink,
          },
        ]}
      >
        {label}
      </Text>
    </View>
  );
}

/**
 * A selectable pill (filters, model choices). Selected chips take the accent tint. `count` adds a
 * quiet number after the label (a filter's matches, as in Orca's section counts) and `icon` a
 * leading SF Symbol tinted like the label.
 */
export function Chip({
  label,
  selected,
  onPress,
  disabled,
  count,
  icon,
  accessibilityLabel,
  allowWrap = false,
}: {
  readonly label: string;
  readonly selected?: boolean;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly count?: number;
  readonly icon?: IconName;
  readonly accessibilityLabel?: string;
  readonly allowWrap?: boolean;
}) {
  const palette = usePalette();
  const { fontScale } = useWindowDimensions();
  const scale = allowWrap ? fontScale : Math.min(fontScale, maxFontScale.chrome);
  const { fill, ink } = toneColors(palette, selected ? "accent" : "neutral");
  const color = selected ? ink : palette.text;
  return (
    <PressableScale
      accessibilityLabel={
        accessibilityLabel ?? (count !== undefined ? `${label}, ${count}` : undefined)
      }
      accessibilityRole="button"
      accessibilityState={{ selected: Boolean(selected), disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={6}
      style={[
        styles.chip,
        {
          backgroundColor: fill,
          borderColor: selected ? palette.accentText : palette.borderDefault,
        },
        disabled ? styles.disabled : null,
      ]}
      pressedStyle={{ opacity: 0.8 }}
    >
      {icon ? <Icon color={color} name={icon} size={12} weight="semibold" /> : null}
      <Text
        maxFontSizeMultiplier={allowWrap ? undefined : maxFontScale.chrome}
        numberOfLines={allowWrap ? undefined : 1}
        style={[
          text.subheadline,
          {
            lineHeight: scaledLineHeight(text.subheadline.lineHeight, scale),
            color,
            fontWeight: selected ? weight.semibold : weight.normal,
            flexShrink: 1,
          },
        ]}
      >
        {label}
      </Text>
      {count !== undefined ? (
        <Text
          maxFontSizeMultiplier={allowWrap ? undefined : maxFontScale.chrome}
          style={[
            text.subheadline,
            styles.count,
            {
              lineHeight: scaledLineHeight(text.subheadline.lineHeight, scale),
              color: selected ? ink : palette.textSoft,
            },
          ]}
        >
          {count}
        </Text>
      ) : null}
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  badge: {
    alignSelf: "flex-start",
    paddingHorizontal: spacing.sm2,
    paddingVertical: spacing.xxs,
    borderRadius: radius.sm2,
  },
  chip: {
    minHeight: hitSize.compact,
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    maxWidth: "100%",
    gap: spacing.sm2,
  },
  count: { fontVariant: ["tabular-nums"] },
  disabled: { opacity: 0.45 },
});
