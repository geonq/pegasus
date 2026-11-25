import * as Haptics from "expo-haptics";
import { useEffect, useRef, useState } from "react";
import { Clipboard, Platform, StyleSheet, Text, View } from "react-native";
import { Icon, PressableScale, Spinner, useOverlay } from "../../ui";
import { hitSize, maxFontScale, radius, spacing, text, usePalette } from "../../theme";
import { parsePatch } from "../review/review-logic";
import { turnLabel, type ChatRow, type TurnVerdict } from "./turns";

const MONO = Platform.select({ ios: "Menlo", default: "monospace" });
/** An inline diff stays a glance; Review changes has the whole file. */
const DIFF_ROWS = 40;

/** One clock per live bar, so only that label redraws each second. */
function useNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  return now;
}

const VERDICT_ICON: Record<Exclude<TurnVerdict, "working">, "checkmark" | "stop.fill" | "xmark"> = {
  worked: "checkmark",
  stopped: "stop.fill",
  failed: "xmark",
};

/**
 * Orca's turn bar under the prompt: "Working for 41s" while the turn runs, then "Worked for
 * 4m 12s · 9 steps" (or "Stopped after", "Failed after"), which unfolds the turn's work.
 */
export function TurnBar({
  row,
  onToggle,
}: {
  readonly row: Extract<ChatRow, { kind: "turn" }>;
  readonly onToggle: (id: string) => void;
}) {
  const palette = usePalette();
  const live = row.verdict === "working";
  const now = useNow(live);
  const label = turnLabel(row.verdict, live ? now - row.startedAt : (row.durationMs ?? 0));
  const folds = row.folded > 0;
  const tone =
    row.verdict === "failed"
      ? palette.dangerText
      : row.verdict === "stopped"
        ? palette.warningText
        : palette.textMuted;
  const content = (
    <>
      <View style={styles.barRule}>
        <View style={[styles.rule, { backgroundColor: palette.line }]} />
      </View>
      <View style={styles.barLabel}>
        {live ? (
          <Spinner size={11} />
        ) : (
          <Icon
            color={tone}
            name={VERDICT_ICON[row.verdict as Exclude<TurnVerdict, "working">]}
            size={10}
            weight="bold"
          />
        )}
        <Text
          maxFontSizeMultiplier={maxFontScale.chrome}
          numberOfLines={1}
          style={[text.footnote, styles.tabular, { color: tone }]}
        >
          {label}
          {folds && !row.expanded ? (
            <Text style={{ color: palette.textSoft }}>
              {` · ${row.folded} ${row.folded === 1 ? "step" : "steps"}`}
            </Text>
          ) : null}
        </Text>
        {folds ? (
          <Icon
            color={palette.textSoft}
            name={row.expanded ? "chevron.up" : "chevron.down"}
            size={9}
            weight="bold"
          />
        ) : null}
      </View>
      <View style={styles.barRule}>
        <View style={[styles.rule, { backgroundColor: palette.line }]} />
      </View>
    </>
  );
  if (!folds) {
    return (
      <View
        accessibilityLabel={live ? `Agent is responding, ${label}` : label}
        accessible
        style={styles.bar}
      >
        {content}
      </View>
    );
  }
  return (
    <PressableScale
      accessibilityHint={row.expanded ? "Folds the turn's work" : "Shows the turn's work"}
      accessibilityLabel={`${label}, ${row.folded} ${row.folded === 1 ? "step" : "steps"}`}
      accessibilityRole="button"
      accessibilityState={{ expanded: row.expanded }}
      hitSlop={{ top: 6, bottom: 6 }}
      onPress={() => onToggle(row.id)}
      pressedStyle={{ opacity: 0.6 }}
      style={styles.bar}
    >
      {content}
    </PressableScale>
  );
}

/** The running turn's tail: what the agent is doing now, announced politely. */
export function LiveLine({ label }: { readonly label: string }) {
  const palette = usePalette();
  return (
    <View
      accessibilityLiveRegion="polite"
      accessible
      accessibilityLabel={label}
      style={styles.live}
    >
      <Spinner size={12} />
      <Text numberOfLines={1} style={[text.footnote, styles.flex, { color: palette.textMuted }]}>
        {label}
      </Text>
    </View>
  );
}

/** An error the PC wrote into the chat: kept in sight, never folded into the turn. */
export function ErrorRow({ label, detail }: { readonly label: string; readonly detail?: string }) {
  const palette = usePalette();
  return (
    <View
      accessibilityRole="alert"
      style={[
        styles.error,
        { backgroundColor: palette.dangerTint, borderColor: palette.dangerTintBorder },
      ]}
    >
      <Icon color={palette.dangerText} name="exclamationmark.triangle.fill" size={13} />
      <View style={styles.flex}>
        <Text selectable style={[text.footnote, { color: palette.dangerText }]}>
          {label}
        </Text>
        {detail ? (
          <Text selectable style={[styles.mono, { color: palette.dangerText }]}>
            {detail}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

/** Orca's "New" divider above the first row that came in while the person read back. */
export function NewDivider() {
  const palette = usePalette();
  return (
    <View accessibilityLabel="New messages below" accessible style={styles.newRow}>
      <Text
        maxFontSizeMultiplier={maxFontScale.chrome}
        style={[text.caption, styles.semibold, { color: palette.accentText }]}
      >
        New
      </Text>
      <View style={[styles.rule, { backgroundColor: palette.accentText, opacity: 0.4 }]} />
    </View>
  );
}

/** An edit call's change, tinted, as the agent made it; long patches stop at 40 lines. */
export function InlineDiff({ patch }: { readonly patch: string }) {
  const palette = usePalette();
  const rows = parsePatch(patch);
  const shown = rows.slice(0, DIFF_ROWS);
  return (
    <View
      accessibilityLabel={`Change with ${rows.filter((row) => row.kind === "added").length} added and ${rows.filter((row) => row.kind === "removed").length} removed lines`}
      style={[
        styles.diff,
        { backgroundColor: palette.codeBlock, borderColor: palette.borderDefault },
      ]}
    >
      {shown.map((row, index) => {
        if (row.kind === "gap" || row.kind === "note") {
          return (
            <Text key={index} style={[styles.diffLine, { color: palette.textSoft }]}>
              {row.kind === "gap" ? `⋯ ${row.count} unchanged lines` : row.text}
            </Text>
          );
        }
        const added = row.kind === "added";
        const removed = row.kind === "removed";
        return (
          <Text
            key={index}
            numberOfLines={1}
            selectable
            style={[
              styles.diffLine,
              {
                color: added
                  ? palette.successText
                  : removed
                    ? palette.dangerText
                    : palette.textMuted,
                backgroundColor: added
                  ? palette.successTint
                  : removed
                    ? palette.dangerTint
                    : "transparent",
              },
            ]}
          >
            {added ? "+ " : removed ? "- " : "  "}
            {row.text}
          </Text>
        );
      })}
      {rows.length > DIFF_ROWS ? (
        <Text style={[styles.diffLine, { color: palette.textSoft }]}>
          {`${rows.length - DIFF_ROWS} more lines in Review changes`}
        </Text>
      ) : null}
    </View>
  );
}

/** Copies text with a selection tick; true when the clipboard took it. */
export function copyText(value: string): boolean {
  try {
    Clipboard.setString(value);
    Haptics.selectionAsync().catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

/** T3's copy button under a reply: the glyph turns into a check for 1.2 s. */
export function CopyButton({ value, label }: { readonly value: string; readonly label: string }) {
  const palette = usePalette();
  const overlay = useOverlay();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => (timer.current ? clearTimeout(timer.current) : undefined), []);
  return (
    <PressableScale
      accessibilityLabel={copied ? "Copied" : label}
      accessibilityRole="button"
      hitSlop={8}
      onPress={() => {
        if (!copyText(value)) {
          overlay.toast({ message: "Could not copy. Try again.", tone: "danger" });
          return;
        }
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1200);
      }}
      pressedStyle={{ backgroundColor: palette.overlayActive }}
      style={styles.copy}
    >
      <Icon
        color={copied ? palette.successText : palette.textSoft}
        name={copied ? "checkmark" : "doc.on.doc"}
        size={13}
      />
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  semibold: { fontWeight: "600" },
  tabular: { fontVariant: ["tabular-nums"], flexShrink: 1 },
  bar: {
    minHeight: hitSize.compact,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  barRule: { flex: 1, minWidth: spacing.md, justifyContent: "center" },
  barLabel: { flexDirection: "row", alignItems: "center", gap: spacing.sm2, flexShrink: 1 },
  // No flex here: in the column-direction barRule it would fill the bar's height.
  rule: { height: StyleSheet.hairlineWidth },
  live: {
    minHeight: hitSize.compact,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  error: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  mono: { fontFamily: MONO, fontSize: text.caption.fontSize, lineHeight: text.caption.lineHeight },
  newRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, minHeight: 24 },
  diff: {
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: spacing.xs,
    overflow: "hidden",
  },
  diffLine: {
    fontFamily: MONO,
    fontSize: 11,
    lineHeight: 16,
    paddingHorizontal: spacing.sm,
  },
  copy: {
    width: hitSize.compact,
    height: hitSize.compact,
    borderRadius: radius.sm,
    alignItems: "center",
    justifyContent: "center",
  },
});
