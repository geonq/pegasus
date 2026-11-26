import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import Animated, { FadeIn, LinearTransition, ReduceMotion } from "react-native-reanimated";
import { pendingDialogsOf } from "../../api/chats";
import type { DesktopAppState, PendingDialog, PendingDialogAnswer } from "../../api/types";
import { ApprovalCard } from "../../components/ApprovalCard";
import { Icon } from "../../ui";
import { maxFontScale, motion, radius, spacing, text, usePalette } from "../../theme";
import { settle, type Receipt } from "./receipts";

const ENTER = FadeIn.duration(motion.slow).reduceMotion(ReduceMotion.System);
const LAYOUT = LinearTransition.duration(motion.slow).reduceMotion(ReduceMotion.System);

export interface ChatDialog {
  readonly dialog: PendingDialog;
  readonly workspaceId: string;
  readonly sessionId: string;
  /** The subagent a child's dialog came from; absent for the chat's own. */
  readonly from?: string;
}

/**
 * Everything waiting on the person in this chat: its own dialogs first, then its subagents'
 * (T3's ChildThreadApprovals), answered in place through the same remote call.
 */
export function dialogsFor(
  state: DesktopAppState | null,
  workspaceId: string,
  sessionId: string,
): ChatDialog[] {
  const own = pendingDialogsOf(state?.sessionExtensionUiBySession, workspaceId, sessionId).map(
    (dialog) => ({ dialog, workspaceId, sessionId }),
  );
  const children = (state?.orchestrationChildren ?? [])
    .filter(
      (child) => child.parentWorkspaceId === workspaceId && child.parentSessionId === sessionId,
    )
    .flatMap((child) =>
      pendingDialogsOf(
        state?.sessionExtensionUiBySession,
        child.childWorkspaceId,
        child.childSessionId,
      ).map((dialog) => ({
        dialog,
        workspaceId: child.childWorkspaceId,
        sessionId: child.childSessionId,
        from: child.title,
      })),
    );
  return [...own, ...children];
}

/**
 * The dialogs at the end of the chat and, above them, a receipt for each one that has been
 * answered since the chat opened (Orca's NativeChatResolutionReceipt): what was decided and
 * whether this phone decided it. Only the first dialog is a full card; the rest wait in line.
 */
export function DialogStack({
  dialogs,
  onAnswer,
}: {
  readonly dialogs: readonly ChatDialog[];
  readonly onAnswer: (dialog: ChatDialog, answer: PendingDialogAnswer) => Promise<void>;
}) {
  const seen = useRef(new Map<string, { dialog: PendingDialog; from?: string }>());
  const answers = useRef(new Map<string, PendingDialogAnswer>());
  const [receipts, setReceipts] = useState<readonly Receipt[]>([]);
  const pendingKey = dialogs.map((entry) => entry.dialog.requestId).join("\u0000");

  useEffect(() => {
    const pending = new Set(dialogs.map((entry) => entry.dialog.requestId));
    const settled = settle(seen.current, pending, answers.current);
    for (const receipt of settled) seen.current.delete(receipt.requestId);
    for (const entry of dialogs) {
      seen.current.set(entry.dialog.requestId, {
        dialog: entry.dialog,
        ...(entry.from ? { from: entry.from } : {}),
      });
    }
    // Three are enough to see what was just decided; older ones are history.
    if (settled.length > 0) setReceipts((current) => [...current, ...settled].slice(-3));
    // pendingKey stands in for `dialogs`, which is rebuilt on every state.
  }, [pendingKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const first = dialogs[0];
  if (!first && receipts.length === 0) return null;
  return (
    <View style={styles.stack}>
      {receipts.map((receipt) => (
        <ReceiptRow key={receipt.requestId} receipt={receipt} />
      ))}
      {first ? (
        <Animated.View
          entering={ENTER}
          key={first.dialog.requestId}
          layout={LAYOUT}
          style={styles.card}
        >
          {first.from ? <FromLine name={first.from} /> : null}
          <ApprovalCard
            dialog={first.dialog}
            onAnswer={(answer) => {
              answers.current.set(answer.requestId, answer);
              return onAnswer(first, answer).catch((reason: unknown) => {
                answers.current.delete(answer.requestId);
                throw reason;
              });
            }}
            waiting={dialogs.length}
          />
        </Animated.View>
      ) : null}
    </View>
  );
}

function FromLine({ name }: { readonly name: string }) {
  const palette = usePalette();
  return (
    <View style={styles.from}>
      <Icon color={palette.textSoft} name="person.2" size={11} />
      <Text
        maxFontSizeMultiplier={maxFontScale.chrome}
        style={[
          text.caption,
          styles.flex,
          { lineHeight: text.caption.lineHeight, color: palette.textMuted },
        ]}
      >
        From {name}
      </Text>
    </View>
  );
}

function ReceiptRow({ receipt }: { readonly receipt: Receipt }) {
  const palette = usePalette();
  const color =
    receipt.tone === "success"
      ? palette.successText
      : receipt.tone === "danger"
        ? palette.dangerText
        : palette.textMuted;
  const icon =
    receipt.tone === "success"
      ? "checkmark.circle.fill"
      : receipt.tone === "danger"
        ? "xmark.circle.fill"
        : "minus.circle.fill";
  return (
    <Animated.View
      accessibilityLabel={`${receipt.title}: ${receipt.outcome}${receipt.from ? `, from ${receipt.from}` : ""}`}
      accessible
      entering={ENTER}
      layout={LAYOUT}
      style={[styles.receipt, { borderLeftColor: palette.lineStrong }]}
    >
      <Text
        maxFontSizeMultiplier={maxFontScale.chrome}
        style={[text.footnote, { lineHeight: text.footnote.lineHeight, color: palette.text }]}
      >
        {receipt.title}
      </Text>
      <View style={styles.outcome}>
        <Icon color={color} name={icon} size={12} />
        <Text
          maxFontSizeMultiplier={maxFontScale.chrome}
          style={[text.caption, styles.flex, { lineHeight: text.caption.lineHeight, color }]}
        >
          {receipt.outcome}
          {receipt.from ? (
            <Text
              maxFontSizeMultiplier={maxFontScale.chrome}
              style={{ color: palette.textSoft }}
            >{` · ${receipt.from}`}</Text>
          ) : null}
        </Text>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: spacing.md, paddingTop: spacing.xs },
  card: { gap: spacing.xs },
  flex: { flex: 1, minWidth: 0 },
  from: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    paddingHorizontal: spacing.xs,
  },
  receipt: {
    borderLeftWidth: 2,
    paddingLeft: spacing.md,
    paddingVertical: spacing.xxs,
    gap: spacing.xxs,
    borderRadius: radius.xs,
  },
  outcome: { flexDirection: "row", alignItems: "flex-start", gap: spacing.xs },
});
