import * as Haptics from "expo-haptics";
import { memo } from "react";
import { Image, Platform, StyleSheet, Text, View } from "react-native";
import type { TranscriptMessage, TranscriptTool } from "../../api/types";
import { formatDuration, type WorkLogRow } from "../../api/worklog";
import { Markdown } from "../../components/Markdown";
import { Icon, PressableScale, StateOrb } from "../../ui";
import { hitSize, radius, spacing, text, usePalette } from "../../theme";
import { CopyButton, ErrorRow, InlineDiff, LiveLine, NewDivider, TurnBar } from "./ChatRows";
import { activityForTool } from "./activity-state";
import { GenerativeUiCard } from "./GenerativeUiCard";
import { humanToolName, toolPatch, toolRunSentence, type ChatRow } from "./turns";
import { messageImages, type MessageImage } from "./wire";

/** What a long-press on a message offers; the screen owns the actions. */
export interface MessageActions {
  readonly onLongPress: (message: TranscriptMessage) => void;
  readonly onOpenImage: (image: MessageImage) => void;
  readonly onCopyCode: () => void;
}

/**
 * One row of the work log. Messages read like the desktop timeline: the person's own text in a
 * muted bubble on the right, the agent's markdown full width. Tool runs fold into one card with
 * status and duration; tapping it lists each call with its own time and detail.
 */
export const TranscriptRow = memo(function TranscriptRow({
  row,
  expanded,
  onToggle,
  workspaceId,
  sessionId,
  sessionRunning,
  isLast,
  actions,
}: {
  readonly row: ChatRow;
  readonly actions: MessageActions;
  readonly expanded: boolean;
  readonly onToggle: (id: string) => void;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly sessionRunning: boolean;
  /** The newest row while the run is live streams its markdown in. */
  readonly isLast: boolean;
}) {
  const palette = usePalette();
  if (row.kind === "turn") return <TurnBar onToggle={onToggle} row={row} />;
  if (row.kind === "live") return <LiveLine label={row.label} />;
  if (row.kind === "error") {
    return <ErrorRow label={row.label} {...(row.detail ? { detail: row.detail } : {})} />;
  }
  if (row.kind === "new") return <NewDivider />;
  if (row.kind === "message") {
    const { item } = row;
    if (item.role === "assistant") {
      const streaming = isLast && sessionRunning;
      return (
        <PressableScale
          // The markdown is a native view VoiceOver cannot read through the pressable: say the text.
          accessibilityLabel={item.text.replace(/[`*_~#>]+/gu, "")}
          accessibilityHint="Long-press for copy and more"
          delayLongPress={350}
          onLongPress={() => actions.onLongPress(item)}
          pressedStyle={null}
          style={styles.assistant}
        >
          <Markdown onCopyCode={actions.onCopyCode} streaming={streaming} text={item.text} />
          {isLast && !streaming && item.text ? (
            <View style={styles.replyActions}>
              <CopyButton label="Copy reply" value={item.text} />
            </View>
          ) : null}
        </PressableScale>
      );
    }
    if (item.role !== "user") {
      return (
        <View accessibilityRole="text" style={styles.divider}>
          <View style={[styles.rule, { backgroundColor: palette.line }]} />
          <Text style={[text.caption, { color: palette.textMuted }]}>
            {item.role === "compactionSummary" ? "Context compacted" : "Branch summary"}
          </Text>
          <View style={[styles.rule, { backgroundColor: palette.line }]} />
        </View>
      );
    }
    const images = messageImages(item);
    return (
      <View style={styles.userColumn}>
        {images.length > 0 ? (
          <View style={styles.images}>
            {images.map((image, index) => (
              <PressableScale
                accessibilityHint="Opens the photo"
                accessibilityLabel={image.name ?? "Attached photo"}
                accessibilityRole="imagebutton"
                key={`${index}:${image.name ?? ""}`}
                onPress={() => actions.onOpenImage(image)}
              >
                <Image
                  source={{ uri: image.uri }}
                  style={[styles.image, { backgroundColor: palette.surface }]}
                />
              </PressableScale>
            ))}
          </View>
        ) : null}
        {item.text ? (
          <PressableScale
            accessibilityHint="Long-press to copy, edit or send again"
            delayLongPress={350}
            onLongPress={() => actions.onLongPress(item)}
            style={[styles.userBubble, { backgroundColor: palette.userBubble }]}
          >
            <Text style={[text.body, { color: palette.textStrong }]}>{item.text}</Text>
          </PressableScale>
        ) : null}
      </View>
    );
  }
  if (row.kind === "custom") {
    return (
      <View style={styles.assistant}>
        <Markdown text={row.text} />
      </View>
    );
  }
  if (row.kind === "ui") {
    return (
      <GenerativeUiCard
        sessionId={sessionId}
        sessionRunning={sessionRunning}
        tool={row.tool}
        workspaceId={workspaceId}
      />
    );
  }
  if (row.kind === "activity") {
    return (
      <View style={styles.activity}>
        <Text style={[text.footnote, { color: palette.textMuted }]}>{row.label}</Text>
        {row.entries.map((entry) => (
          <Text key={entry} style={[text.footnote, { color: palette.textSoft }]}>
            {"  ·  "}
            {entry}
          </Text>
        ))}
      </View>
    );
  }
  if (row.kind === "thinking") {
    const duration = row.durationMs === undefined ? null : formatDuration(row.durationMs);
    const label = duration ? `Thought for ${duration}` : "Thinking";
    return (
      <PressableScale
        accessibilityHint={expanded ? "Hides the reasoning" : "Shows the reasoning"}
        accessibilityLabel={label}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => onToggle(row.id)}
        style={styles.thinking}
        pressedStyle={{ opacity: 0.6 }}
      >
        <View style={styles.thinkingLine}>
          <Icon name="brain" color={palette.textSoft} size={12} />
          <Text style={[text.footnote, { color: palette.textMuted }]}>{label}</Text>
          <Icon
            name={expanded ? "chevron.down" : "chevron.right"}
            color={palette.textSoft}
            size={10}
          />
        </View>
        {expanded && row.text ? (
          <Text selectable style={[text.footnote, styles.italic, { color: palette.textMuted }]}>
            {row.text}
          </Text>
        ) : null}
      </PressableScale>
    );
  }
  return <ToolRun expanded={expanded} onToggle={onToggle} row={row} />;
});

function ToolRun({
  row,
  expanded,
  onToggle,
}: {
  readonly row: Extract<WorkLogRow, { kind: "tools" }>;
  readonly expanded: boolean;
  readonly onToggle: (id: string) => void;
}) {
  const palette = usePalette();
  // The desktop's quiet tool-group line (timeline-item.tsx TimelineToolGroupItem): a chevron and one
  // sentence in --muted-strong, no card; open, it lists each call as the desktop's tool rows.
  const title = toolRunSentence(row.tools, row.running);
  const latest = row.tools[row.tools.length - 1];
  const time = row.durationMs === undefined ? null : formatDuration(row.durationMs);
  return (
    <View>
      <PressableScale
        accessibilityHint={expanded ? "Hides the steps" : "Lists each step"}
        accessibilityLabel={`${title}${row.failed > 0 ? `, ${row.failed} failed` : ""}${time ? `, ${time}` : ""}`}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => onToggle(row.id)}
        pressedStyle={{ opacity: 0.6 }}
        style={styles.toolHeader}
      >
        {row.running ? (
          <StatusGlyph
            status="running"
            toolName={row.tools.find((tool) => tool.status === "running")?.toolName}
          />
        ) : (
          <View style={styles.glyph}>
            <Icon
              name={expanded ? "chevron.down" : "chevron.right"}
              color={palette.textSoft}
              size={11}
              weight="semibold"
            />
          </View>
        )}
        <Text
          numberOfLines={1}
          style={[text.footnote, styles.shrink, { color: palette.textMutedStrong }]}
        >
          {title}
          {row.running && latest ? (
            <Text style={{ color: palette.textSoft }}>{`  ${latest.label}`}</Text>
          ) : null}
        </Text>
        {row.failed > 0 ? (
          <View accessible={false} style={styles.failed}>
            <View style={[styles.pip, { backgroundColor: palette.danger }]} />
            <Text
              style={[text.caption, { color: palette.dangerText }]}
            >{`${row.failed} failed`}</Text>
          </View>
        ) : null}
        {time ? (
          <Text style={[text.caption, styles.tabular, { color: palette.textSoft }]}>{time}</Text>
        ) : null}
      </PressableScale>
      {expanded ? (
        <View style={[styles.toolList, { borderLeftColor: palette.line }]}>
          {row.tools.map((tool, index) => (
            <ToolLine duration={row.durations[index]} key={tool.id} tool={tool} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function ToolLine({
  tool,
  duration,
}: {
  readonly tool: TranscriptTool;
  readonly duration?: number;
}) {
  const palette = usePalette();
  const patch = toolPatch(tool);
  // The desktop's .timeline-tool row: label in --muted-strong, then the tool's name, quiet
  // ("Ran npx tsc  Bash"); a running or failed call says so after the name.
  const meta =
    tool.status === "success"
      ? humanToolName(tool.toolName)
      : `${humanToolName(tool.toolName)} · ${tool.status === "running" ? "running" : "failed"}`;
  return (
    <View style={styles.toolLine}>
      <StatusGlyph status={tool.status} toolName={tool.toolName} />
      <View style={styles.toolTitles}>
        <Text
          selectable
          style={[
            text.footnote,
            { color: tool.status === "error" ? palette.dangerText : palette.textMutedStrong },
          ]}
        >
          {tool.label}
          <Text style={[text.caption, { color: palette.textSoft }]}>{`  ${meta}`}</Text>
        </Text>
        {patch ? (
          <InlineDiff patch={patch} />
        ) : tool.detail ? (
          <Text
            selectable
            style={[styles.mono, { lineHeight: text.caption.lineHeight, color: palette.textMuted }]}
          >
            {tool.detail}
          </Text>
        ) : null}
        {duration !== undefined ? (
          <Text style={[text.caption, { color: palette.textSoft }]}>
            {formatDuration(duration)}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

/** A shape per status, so it never relies on colour alone. */
function StatusGlyph({
  status,
  toolName,
}: {
  readonly status: TranscriptTool["status"];
  readonly toolName?: string | undefined;
}) {
  const palette = usePalette();
  if (status === "running") {
    return (
      <View accessible accessibilityLabel="Running" style={styles.glyph}>
        <StateOrb size={16} state={toolName ? activityForTool(toolName) : "connecting"} />
      </View>
    );
  }
  // Like the desktop: a finished call needs no badge (a quiet tick), a failure gets a red mark.
  const [name, color, label] =
    status === "error"
      ? (["xmark.circle.fill", palette.danger, "Failed"] as const)
      : (["checkmark", palette.textSoft, "Done"] as const);
  return (
    <View accessible accessibilityLabel={label} style={styles.glyph}>
      <Icon name={name} color={color} size={status === "error" ? 13 : 11} weight="semibold" />
    </View>
  );
}

/** Light tick for expand/collapse; kept here so every disclosure in the log feels the same. */
export function selectionHaptic() {
  Haptics.selectionAsync().catch(() => undefined);
}

const styles = StyleSheet.create({
  assistant: { paddingVertical: spacing.xs },
  replyActions: { flexDirection: "row", marginLeft: -spacing.sm, marginTop: -spacing.xs },
  shrink: { flexShrink: 1 },
  tabular: { fontVariant: ["tabular-nums"] },
  failed: { flexDirection: "row", alignItems: "center", gap: spacing.xs },
  pip: { width: 6, height: 6, borderRadius: radius.pill },
  divider: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingVertical: spacing.sm,
  },
  rule: { flex: 1, height: StyleSheet.hairlineWidth },
  userColumn: { alignItems: "flex-end", gap: spacing.xs, paddingVertical: spacing.xs },
  // .timeline-item__bubble: --surface-muted, --radius-xl, 12/16 padding, no border.
  userBubble: {
    maxWidth: "86%",
    borderRadius: radius.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  images: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: spacing.xs },
  image: { width: 96, height: 96, borderRadius: radius.md },
  activity: { paddingVertical: spacing.xxs, gap: spacing.xxs },
  thinking: {
    minHeight: hitSize.compact,
    justifyContent: "center",
    gap: spacing.xs,
    paddingVertical: spacing.xs,
  },
  italic: { fontStyle: "italic" },
  thinkingLine: { flexDirection: "row", alignItems: "center", gap: spacing.sm2 },
  // A 44 pt tap target around the desktop's 24 px line.
  toolHeader: {
    minHeight: hitSize.min,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm2,
  },
  toolTitles: { flex: 1, minWidth: 0, gap: spacing.xxs },
  // .timeline-tool-group__calls: inset 20 px under the chevron, with the desktop's guide line.
  toolList: {
    marginLeft: spacing.sm,
    paddingLeft: spacing.md,
    borderLeftWidth: StyleSheet.hairlineWidth,
    paddingBottom: spacing.sm,
    gap: spacing.sm,
  },
  toolLine: { flexDirection: "row", alignItems: "flex-start", gap: spacing.sm },
  glyph: { width: 16, height: 18, alignItems: "center", justifyContent: "center" },
  mono: {
    ...text.mono,
    fontSize: text.caption.fontSize,
    lineHeight: text.caption.lineHeight,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
  },
});
