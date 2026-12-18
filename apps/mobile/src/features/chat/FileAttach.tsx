import * as DocumentPicker from "expo-document-picker";
import { File, UploadTask } from "expo-file-system";
import { useCallback, useEffect, useRef, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { usePegasus } from "../../state/PegasusProvider";
import { Icon, PressableScale, Spinner } from "../../ui";
import { maxFontScale, radius, spacing, text, usePalette } from "../../theme";
import {
  fileProblem,
  formatBytes,
  parseUploadReply,
  progressLabel,
  readyFiles,
  uploadRequest,
  uploading,
  type FileChip,
} from "./file-upload";

export function useFileAttach(
  target: { readonly workspaceId: string; readonly sessionId: string },
  setError: (message: string | null) => void,
) {
  const pairing = usePegasus((view) => view.pairing);
  const [chips, setChips] = useState<readonly FileChip[]>([]);
  const chipsRef = useRef(chips);
  chipsRef.current = chips;
  const aborts = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const running = aborts.current;
    return () => running.forEach((abort) => abort.abort());
  }, []);

  const update = (id: string, next: FileChip | null) =>
    setChips((current) =>
      next
        ? current.map((chip) => (chip.id === id ? next : chip))
        : current.filter((chip) => chip.id !== id),
    );

  const upload = async (asset: DocumentPicker.DocumentPickerAsset, id: string) => {
    if (!pairing) throw new Error("This phone is not paired.");
    const mimeType = asset.mimeType || "application/octet-stream";
    const request = uploadRequest(pairing, target, asset.name);
    const abort = new AbortController();
    aborts.current.set(id, abort);
    try {
      const result = await new UploadTask(new File(asset.uri), request.url, {
        headers: request.headers,
        mimeType,
        sessionType: "foreground",
        signal: abort.signal,
        onProgress: ({ bytesSent, totalBytes }) =>
          update(id, {
            id,
            state: "uploading",
            name: asset.name,
            sent: bytesSent,
            total: totalBytes,
          }),
      }).uploadAsync();
      const reply = parseUploadReply(result.status, result.body, id, mimeType, pairing.hostName);
      update(
        id,
        "attachment" in reply
          ? { id, state: "ready", attachment: reply.attachment }
          : { id, state: "failed", name: asset.name, error: reply.error },
      );
    } catch (reason) {
      if (abort.signal.aborted) return;
      const message = reason instanceof Error ? reason.message : String(reason);
      update(id, { id, state: "failed", name: asset.name, error: `Upload failed: ${message}` });
    } finally {
      aborts.current.delete(id);
    }
  };

  const pick = () => {
    DocumentPicker.getDocumentAsync({ type: "*/*", multiple: true, copyToCacheDirectory: true })
      .then((result) => {
        if (result.canceled) return;
        const at = Date.now();
        let current = chipsRef.current;
        result.assets.forEach((asset, index) => {
          const problem = fileProblem(current, { name: asset.name, size: asset.size });
          if (problem) {
            setError(problem);
            return;
          }
          const id = `file-${at}-${index}`;
          const chip: FileChip = {
            id,
            state: "uploading",
            name: asset.name,
            sent: 0,
            total: asset.size ?? 0,
          };
          current = [...current, chip];
          setChips(current);
          void upload(asset, id);
        });
      })
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : String(reason)),
      );
  };

  const remove = (id: string) => {
    aborts.current.get(id)?.abort();
    update(id, null);
  };

  const clear = useCallback(() => setChips([]), []);

  return { chips, pick, remove, clear, files: readyFiles(chips), busy: uploading(chips) };
}

export function FileChips({
  chips,
  disabled,
  onRemove,
}: {
  readonly chips: readonly FileChip[];
  readonly disabled: boolean;
  readonly onRemove: (id: string) => void;
}) {
  const palette = usePalette();
  if (chips.length === 0) return null;
  return (
    <ScrollView
      contentContainerStyle={styles.row}
      horizontal
      showsHorizontalScrollIndicator={false}
    >
      {chips.map((chip) => {
        const name = chip.state === "ready" ? chip.attachment.name : chip.name;
        const detail =
          chip.state === "ready"
            ? formatBytes(chip.attachment.sizeBytes)
            : chip.state === "uploading"
              ? progressLabel(chip.sent, chip.total)
              : chip.error;
        const failed = chip.state === "failed";
        return (
          <View
            accessibilityLabel={`${name}, ${detail}`}
            key={chip.id}
            style={[
              styles.chip,
              {
                backgroundColor: failed ? palette.dangerTint : palette.overlaySubtle,
                borderColor: failed ? palette.dangerTintBorder : palette.borderDefault,
              },
            ]}
          >
            {chip.state === "uploading" ? (
              <Spinner color={palette.textMuted} size={12} />
            ) : (
              <Icon
                color={failed ? palette.dangerText : palette.textMuted}
                name={failed ? "exclamationmark.triangle" : "doc"}
                size={12}
              />
            )}
            <View style={styles.text}>
              <Text
                maxFontSizeMultiplier={maxFontScale.chrome}
                numberOfLines={1}
                style={[text.footnote, styles.name, { color: palette.text }]}
              >
                {name}
              </Text>
              <Text
                maxFontSizeMultiplier={maxFontScale.chrome}
                numberOfLines={1}
                style={[text.caption, { color: failed ? palette.dangerText : palette.textMuted }]}
              >
                {detail}
              </Text>
            </View>
            <PressableScale
              accessibilityLabel={chip.state === "uploading" ? `Cancel ${name}` : `Remove ${name}`}
              accessibilityRole="button"
              disabled={disabled}
              hitSlop={10}
              onPress={() => onRemove(chip.id)}
            >
              <Icon color={palette.textSoft} name="xmark" size={10} weight="bold" />
            </PressableScale>
          </View>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  row: { gap: spacing.sm, paddingHorizontal: spacing.sm, paddingBottom: spacing.sm },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    maxWidth: 220,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radius.md2,
    borderWidth: StyleSheet.hairlineWidth,
  },
  text: { flexShrink: 1, minWidth: 0 },
  name: { fontWeight: "500" },
});
