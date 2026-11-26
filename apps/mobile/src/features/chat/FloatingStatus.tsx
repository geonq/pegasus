import { useEffect, useState } from "react";
import { formatDuration } from "../../api/worklog";
import { StyleSheet, Text, View, useWindowDimensions } from "react-native";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";
import { isAccessibilityFontScale } from "../../ui/accessibility-layout";
import { GlassCard, Icon, PressableScale, Spinner } from "../../ui";
import { hitSize, maxFontScale, motion, radius, spacing, text, usePalette } from "../../theme";

const ENTER = FadeIn.duration(motion.slow).reduceMotion(ReduceMotion.System);
const EXIT = FadeOut.duration(motion.fast).reduceMotion(ReduceMotion.System);

/**
 * What floats just above the composer, like T3's floating working control: a "Working" pill with
 * the elapsed time and current step while the run is live, and a jump-to-latest button once the
 * person has scrolled up. Both sit on the shared glass so the transcript reads through neither.
 */
export function FloatingStatus({
  working,
  stopping = false,
  showJump,
  unread = 0,
  onJump,
}: {
  /** When the run started (epoch ms) and its current step; null when idle. */
  readonly working: { readonly since: number; readonly step?: string } | null;
  /** Stop was sent and the PC has not ended the run yet. */
  readonly stopping?: boolean;
  readonly showJump: boolean;
  /** Rows that arrived while the person read back (Orca's new-rows marker). */
  readonly unread?: number;
  readonly onJump: () => void;
}) {
  const palette = usePalette();
  const { fontScale } = useWindowDimensions();
  const largeText = isAccessibilityFontScale(fontScale);
  // The clock lives here, so only this pill re-renders every second, not the transcript.
  const [now, setNow] = useState(() => Date.now());
  const since = working?.since;
  useEffect(() => {
    if (since === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  if (!working && !showJump) return null;
  const elapsed = working ? formatDuration(now - working.since) : "";
  return (
    <View pointerEvents="box-none" style={[styles.row, largeText ? styles.rowLarge : null]}>
      {working ? (
        <Animated.View entering={ENTER} exiting={EXIT} style={styles.shrink}>
          <GlassCard padded={false} style={styles.pill}>
            <View
              accessibilityLabel={
                stopping ? "Stopping" : `Working${working.step ? `, ${working.step}` : ""}`
              }
              accessibilityLiveRegion="polite"
              accessible
              style={styles.pillInner}
            >
              <Spinner size={12} />
              <Text
                maxFontSizeMultiplier={maxFontScale.chrome}
                style={[text.footnote, styles.flexText, { color: palette.text }]}
              >
                <Text style={styles.semibold}>{stopping ? "Stopping…" : "Working"}</Text>
                <Text style={[styles.tabular, { color: palette.textMuted }]}>
                  {stopping ? "" : ` · ${elapsed}${working.step ? ` · ${working.step}` : ""}`}
                </Text>
              </Text>
            </View>
          </GlassCard>
        </Animated.View>
      ) : (
        <View style={styles.shrink} />
      )}
      {showJump ? (
        <Animated.View
          entering={ENTER}
          exiting={EXIT}
          style={[styles.keep, largeText ? styles.keepLarge : null]}
        >
          <GlassCard padded={false} style={styles.jump}>
            <PressableScale
              accessibilityLabel={unread > 0 ? `Jump to latest, ${unread} new` : "Jump to latest"}
              accessibilityRole="button"
              onPress={onJump}
              pressedStyle={{ backgroundColor: palette.overlayActive }}
              style={[styles.jumpInner, unread > 0 ? styles.jumpWide : null]}
            >
              <Icon name="arrow.down" color={palette.text} size={16} weight="semibold" />
              {unread > 0 ? (
                <Text
                  style={[
                    text.footnote,
                    styles.semibold,
                    styles.tabular,
                    { color: palette.accentText },
                  ]}
                >
                  {unread} new
                </Text>
              ) : null}
            </PressableScale>
          </GlassCard>
        </Animated.View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.gutter,
    paddingBottom: spacing.xs,
  },
  rowLarge: { flexDirection: "column", alignItems: "stretch" },
  shrink: { flexShrink: 1, flexGrow: 1, alignItems: "flex-start" },
  // The jump button keeps its label's width; the Working pill gives way instead.
  keep: { flexShrink: 0 },
  keepLarge: { alignSelf: "flex-end" },
  pill: { borderRadius: radius.pill, maxWidth: "100%" },
  pillInner: {
    minHeight: 36,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
  },
  flexText: { flexShrink: 1 },
  semibold: { fontWeight: "600" },
  tabular: { fontVariant: ["tabular-nums"] },
  // With a count the button grows to its label ("7 new"); a fixed width clipped it to "7 nev".
  jumpWide: {
    flexDirection: "row",
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
  },
  jump: { borderRadius: radius.pill },
  jumpInner: {
    minWidth: hitSize.min,
    height: hitSize.min,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
});
