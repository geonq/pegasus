import { useEffect, useState } from "react";
import { formatDuration } from "../../api/worklog";
import { StyleSheet, Text, View } from "react-native";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";
import { GlassCard, Icon, PressableScale, StateOrb, type OrbState } from "../../ui";
import { hitSize, maxFontScale, motion, radius, spacing, text, usePalette } from "../../theme";

const ENTER = FadeIn.duration(motion.slow).reduceMotion(ReduceMotion.System);
const EXIT = FadeOut.duration(motion.fast).reduceMotion(ReduceMotion.System);

/**
 * The "Working" pill that floats just above the composer while the run is live, like T3's floating
 * working control: elapsed time and the current step, on the shared glass.
 */
export function FloatingStatus({
  working,
  stopping = false,
}: {
  /** When the run started (epoch ms) and its current step; null when idle. */
  readonly working: {
    readonly since: number;
    readonly step?: string;
    readonly activity?: OrbState;
  } | null;
  /** Stop was sent and the PC has not ended the run yet. */
  readonly stopping?: boolean;
}) {
  const palette = usePalette();
  // The clock lives here, so only this pill re-renders every second, not the transcript.
  const [now, setNow] = useState(() => Date.now());
  const since = working?.since;
  useEffect(() => {
    if (since === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  if (!working) return null;
  const elapsed = formatDuration(now - working.since);
  return (
    <Animated.View entering={ENTER} exiting={EXIT} pointerEvents="box-none" style={styles.row}>
      <GlassCard padded={false} style={styles.pill}>
        <View
          accessibilityLabel={
            stopping ? "Stopping" : `Working${working.step ? `, ${working.step}` : ""}`
          }
          accessibilityLiveRegion="polite"
          accessible
          style={styles.pillInner}
        >
          <StateOrb size={16} state={working.activity ?? "solving"} />
          <Text
            maxFontSizeMultiplier={maxFontScale.chrome}
            style={[text.footnote, styles.flexText, { color: palette.text }]}
          >
            <Text maxFontSizeMultiplier={maxFontScale.chrome} style={styles.semibold}>
              {stopping ? "Stopping…" : "Working"}
            </Text>
            <Text
              maxFontSizeMultiplier={maxFontScale.chrome}
              style={[styles.tabular, { color: palette.textMuted }]}
            >
              {stopping ? "" : ` · ${elapsed}${working.step ? ` · ${working.step}` : ""}`}
            </Text>
          </Text>
        </View>
      </GlassCard>
    </Animated.View>
  );
}

/**
 * The desktop's "New activity below" pill (.timeline-jump on the polish.css glass), shown once the
 * person has scrolled up. It floats on its own over the transcript (the chat screen centres it), so
 * it never takes a row in the composer stack or moves the pills.
 */
export function JumpToLatest({
  unread = 0,
  onJump,
}: {
  /** Rows that arrived while the person read back (Orca's new-rows marker). */
  readonly unread?: number;
  readonly onJump: () => void;
}) {
  const palette = usePalette();
  return (
    <Animated.View entering={ENTER} exiting={EXIT}>
      <GlassCard padded={false} style={styles.jump}>
        <PressableScale
          accessibilityLabel={unread > 0 ? `Jump to latest, ${unread} new` : "Jump to latest"}
          accessibilityRole="button"
          onPress={onJump}
          pressedStyle={{ backgroundColor: palette.overlayActive }}
          style={styles.jumpInner}
        >
          <Icon name="arrow.down" color={palette.textStrong} size={12} weight="semibold" />
          <Text
            maxFontSizeMultiplier={maxFontScale.chrome}
            style={[text.footnote, styles.semibold, { color: palette.textStrong }]}
          >
            New activity below
          </Text>
          {unread > 0 ? (
            <Text
              maxFontSizeMultiplier={maxFontScale.chrome}
              style={[
                text.footnote,
                styles.semibold,
                styles.tabular,
                { color: palette.accentText },
              ]}
            >
              {unread}
            </Text>
          ) : null}
        </PressableScale>
      </GlassCard>
    </Animated.View>
  );
}
const styles = StyleSheet.create({
  row: {
    alignItems: "flex-start",
    paddingHorizontal: spacing.gutter,
    paddingBottom: spacing.xs,
  },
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
  jump: { borderRadius: radius.pill },
  // .timeline-jump: 10/16 padding, pill, label in --fg-strong semibold.
  jumpInner: {
    minHeight: hitSize.min,
    flexDirection: "row",
    gap: spacing.sm2,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
});
