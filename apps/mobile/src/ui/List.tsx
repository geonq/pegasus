import { Children, Fragment, isValidElement, type ReactNode } from "react";
import { StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { scaledLineHeight } from "./accessibility-layout";
import { hitSize, maxFontScale, radius, spacing, text, usePalette } from "../theme";
import { Icon } from "./Icon";
import { MenuButton } from "./MenuButton";
import type { MenuSection } from "./menu-model";
import { PressableScale } from "./PressableScale";

/** A section title above a group: sentence case, muted, like the desktop's settings headings. */
export function SectionHeader({
  title,
  trailing,
}: {
  readonly title: string;
  readonly trailing?: ReactNode;
}) {
  const palette = usePalette();
  const { fontScale } = useWindowDimensions();
  return (
    <View style={styles.header}>
      <Text
        maxFontSizeMultiplier={maxFontScale.chrome}
        accessibilityRole="header"
        style={[
          text.footnote,
          styles.headerText,
          {
            lineHeight: scaledLineHeight(text.footnote.lineHeight, fontScale),
            color: palette.textStrong,
          },
        ]}
      >
        {title}
      </Text>
      {trailing}
    </View>
  );
}

/**
 * A grouped list card (iOS inset grouped, in the desktop's --surface-muted with 12 pt corners).
 * Rows inside get hairline separators inset past the leading edge.
 */
export function ListGroup({
  title,
  footer,
  children,
}: {
  readonly title?: string;
  readonly footer?: string;
  readonly children: ReactNode;
}) {
  const palette = usePalette();
  const { fontScale } = useWindowDimensions();
  const rows = Children.toArray(children).filter(isValidElement);
  return (
    <View style={styles.groupWrap}>
      {title ? <SectionHeader title={title} /> : null}
      <View
        style={[
          styles.group,
          { backgroundColor: palette.surfaceElevated, borderColor: palette.borderDefault },
        ]}
      >
        {rows.map((row, index) => (
          <Fragment key={row.key ?? index}>
            {index > 0 ? (
              <View style={[styles.separator, { backgroundColor: palette.borderLight }]} />
            ) : null}
            {row}
          </Fragment>
        ))}
      </View>
      {footer ? (
        <Text
          maxFontSizeMultiplier={maxFontScale.chrome}
          style={[
            text.footnote,
            styles.footer,
            {
              lineHeight: scaledLineHeight(text.footnote.lineHeight, fontScale),
              color: palette.textMuted,
            },
          ]}
        >
          {footer}
        </Text>
      ) : null}
    </View>
  );
}

export interface ListRowProps {
  readonly label: string;
  readonly description?: string;
  /** Short value on the trailing side. */
  readonly detail?: string;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  /** Shows a chevron and makes the row pressable. */
  readonly onPress?: () => void;
  /** The trailing accessory when the row opens a menu instead of a screen. */
  readonly accessory?: "chevron" | "menu";
  /** Makes the row a picker: tapping opens this Pegasus menu next to it. */
  readonly menu?: readonly MenuSection[];
  readonly menuTitle?: string;
  readonly tone?: "default" | "danger" | "accent";
  readonly disabled?: boolean;
  readonly accessibilityHint?: string;
}

/** One row of a ListGroup: at least 44 pt tall, label left, detail and accessory right. */
export function ListRow({
  label,
  description,
  detail,
  leading,
  trailing,
  onPress,
  tone = "default",
  disabled,
  accessibilityHint,
  accessory,
  menu,
  menuTitle,
}: ListRowProps) {
  const palette = usePalette();
  const { fontScale } = useWindowDimensions();
  const labelColor =
    tone === "danger"
      ? palette.dangerText
      : tone === "accent"
        ? palette.accentText
        : palette.textStrong;
  const content = (
    <View style={[styles.row, disabled ? styles.disabled : null]}>
      {leading ? <View style={styles.leading}>{leading}</View> : null}
      <View style={styles.body}>
        <Text
          maxFontSizeMultiplier={maxFontScale.chrome}
          style={[
            text.body,
            { lineHeight: scaledLineHeight(text.body.lineHeight, fontScale), color: labelColor },
          ]}
        >
          {label}
        </Text>
        {description ? (
          <Text
            maxFontSizeMultiplier={maxFontScale.chrome}
            style={[
              text.footnote,
              {
                lineHeight: scaledLineHeight(text.footnote.lineHeight, fontScale),
                color: palette.textMuted,
              },
            ]}
          >
            {description}
          </Text>
        ) : null}
      </View>
      {detail ? (
        <Text
          maxFontSizeMultiplier={maxFontScale.chrome}
          style={[
            text.body,
            styles.detail,
            {
              lineHeight: scaledLineHeight(text.body.lineHeight, fontScale),
              color: palette.textMuted,
            },
          ]}
        >
          {detail}
        </Text>
      ) : null}
      {trailing}
      {accessory === "menu" || menu ? (
        <Icon name="chevron.up.chevron.down" color={palette.textSoft} size={12} />
      ) : onPress || accessory === "chevron" ? (
        <Icon name="chevron.right" color={palette.textSoft} size={13} weight="semibold" />
      ) : null}
    </View>
  );
  if (menu && !disabled) {
    return (
      <MenuButton
        accessibilityLabel={detail ? `${label}, ${detail}` : label}
        sections={menu}
        {...(menuTitle ? { title: menuTitle } : {})}
        {...(accessibilityHint ? { accessibilityHint } : {})}
      >
        {content}
      </MenuButton>
    );
  }
  if (!onPress) return content;
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(disabled) }}
      {...(accessibilityHint ? { accessibilityHint } : {})}
      disabled={disabled}
      onPress={onPress}
      pressedStyle={{ backgroundColor: palette.overlayActive }}
    >
      {content}
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.lg,
    gap: spacing.md,
  },
  // .settings-section__title: --fg-strong, medium weight; the group sits 10 px under it.
  headerText: { fontWeight: "500", flexShrink: 1 },
  groupWrap: { gap: spacing.md2 },
  // .settings-group: --surface, a --border-default hairline, --radius-2xl, --border-light rules.
  group: { borderRadius: radius.float, overflow: "hidden", borderWidth: StyleSheet.hairlineWidth },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: spacing.lg },
  footer: { paddingHorizontal: spacing.lg },
  // .settings-row: at least 48 tall, 12/16 padding.
  row: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  disabled: { opacity: 0.45 },
  leading: { width: 24, alignItems: "center", justifyContent: "center" },
  body: { flex: 1, minWidth: 0, gap: 2 },
  // 45 % broke a host:port mid-number ("demo.pegasus:4721 / 9"); short labels leave room for more.
  detail: { maxWidth: "60%", flexShrink: 1, textAlign: "right" },
});
