import { CameraView, useCameraPermissions } from "expo-camera";
import * as Haptics from "expo-haptics";
import { useRef, useState } from "react";
import { Linking, StyleSheet, Text, TextInput, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { parsePairingLink } from "../api/pairing";
import { usePegasus, usePegasusStore } from "../state/PegasusProvider";
import { radius, spacing, text, usePalette, useScheme } from "../theme";
import { Button, Icon, Spinner } from "../ui";

/** First run: scan the QR code from Pegasus › Settings › Phone on the PC (or paste its link). */
export function PairScreen() {
  const palette = usePalette();
  const scheme = useScheme();
  const insets = useSafeAreaInsets();
  const { pair } = usePegasusStore();
  const linkError = usePegasus((v) => v.linkError);
  const [permission, requestPermission] = useCameraPermissions();
  const [pasted, setPasted] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const handled = useRef(false);

  const tryPair = async (link: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await pair(parsePairingLink(link));
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
    } catch (reason) {
      handled.current = false;
      setError(reason instanceof Error ? reason.message : String(reason));
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const problem = error ?? linkError;

  return (
    <KeyboardAwareScrollView
      bottomOffset={spacing.xl}
      contentContainerStyle={[
        styles.content,
        { paddingTop: insets.top + spacing.xl, paddingBottom: insets.bottom + spacing.xl },
      ]}
      keyboardShouldPersistTaps="handled"
      style={{ backgroundColor: palette.background }}
    >
      <View style={styles.hero}>
        <View style={[styles.mark, { backgroundColor: palette.primaryFill }]}>
          <Icon
            name="iphone.and.arrow.forward"
            color={palette.onPrimary}
            size={26}
            weight="semibold"
          />
        </View>
        <Text accessibilityRole="header" style={[text.largeTitle, { color: palette.textStrong }]}>
          Pair with your PC
        </Text>
        <View style={styles.steps}>
          {STEPS.map((step, index) => (
            <View accessible key={step} style={styles.step}>
              <View style={[styles.stepNumber, { backgroundColor: palette.surface }]}>
                <Text style={[text.footnote, styles.stepDigit, { color: palette.textStrong }]}>
                  {index + 1}
                </Text>
              </View>
              <Text style={[text.callout, styles.flex, { color: palette.textMuted }]}>{step}</Text>
            </View>
          ))}
        </View>
      </View>

      <View
        style={[
          styles.camera,
          { backgroundColor: palette.surfaceElevated, borderColor: palette.borderDefault },
        ]}
      >
        {permission?.granted ? (
          <>
            <CameraView
              accessibilityLabel="Camera, point it at the QR code on your PC"
              style={StyleSheet.absoluteFill}
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={(result) => {
                if (handled.current) return;
                handled.current = true;
                tryPair(result.data).catch(() => undefined);
              }}
            />
            {/* Orca's scan reticle (pair-scan.tsx:234): four corners where the code goes. */}
            <View pointerEvents="none" style={styles.reticle}>
              {(["tl", "tr", "bl", "br"] as const).map((corner) => (
                <View
                  key={corner}
                  style={[
                    styles.corner,
                    { borderColor: palette.mediaForeground },
                    corner[0] === "t" ? styles.cornerTop : styles.cornerBottom,
                    corner[1] === "l" ? styles.cornerLeft : styles.cornerRight,
                  ]}
                />
              ))}
            </View>
          </>
        ) : (
          <View style={styles.cameraAsk}>
            <Icon name="qrcode.viewfinder" color={palette.textSoft} size={44} weight="regular" />
            <Button
              label={
                permission && !permission.canAskAgain ? "Open Settings" : "Allow camera to scan"
              }
              onPress={() => {
                if (permission && !permission.canAskAgain) {
                  Linking.openSettings().catch(() => undefined);
                } else {
                  requestPermission().catch(() => undefined);
                }
              }}
              variant="accent"
            />
            {permission && !permission.canAskAgain ? (
              <Text style={[text.footnote, styles.centerText, { color: palette.textMuted }]}>
                Camera access is off for Pegasus. Turn it on in Settings, or paste the link below.
              </Text>
            ) : null}
          </View>
        )}
        {busy ? (
          <View style={[styles.busy, { backgroundColor: palette.scrim }]}>
            <Spinner color={palette.onAccent} size={18} />
          </View>
        ) : null}
      </View>

      <Text style={[text.footnote, styles.caption, { color: palette.textMuted }]}>
        Or paste the pairing link
      </Text>
      <View style={styles.pasteRow}>
        <TextInput
          accessibilityLabel="Pairing link"
          value={pasted}
          onChangeText={setPasted}
          onSubmitEditing={() => {
            if (pasted.trim()) tryPair(pasted).catch(() => undefined);
          }}
          placeholder="pegasus://pair?…"
          keyboardAppearance={scheme === "dark" ? "dark" : "light"}
          placeholderTextColor={palette.textSoft}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="go"
          style={[
            text.body,
            styles.input,
            {
              color: palette.textStrong,
              backgroundColor: palette.surfaceElevated,
              borderColor: palette.borderDefault,
            },
          ]}
        />
        <Button
          label="Pair"
          busy={busy}
          disabled={busy || pasted.trim() === ""}
          onPress={() => {
            tryPair(pasted).catch(() => undefined);
          }}
          variant="accent"
        />
      </View>
      {problem ? (
        <View
          accessibilityRole="alert"
          style={[
            styles.error,
            { backgroundColor: palette.dangerTint, borderColor: palette.dangerTintBorder },
          ]}
        >
          <Icon name="exclamationmark.triangle.fill" color={palette.dangerText} size={14} />
          <Text style={[text.footnote, styles.flex, { color: palette.dangerText }]}>
            {problem} Check that Pegasus is open on the PC and both devices are on Tailscale.
          </Text>
        </View>
      ) : null}
    </KeyboardAwareScrollView>
  );
}

// Orca's numbered onboarding steps (MobileHomeEmptyState.tsx:14-40), in Pegasus's words.
const STEPS = [
  "On your PC, open Pegasus › Settings › Phone and choose Show QR code.",
  "Point this camera at the code, or paste the link under it.",
  "Keep Tailscale on for both devices. Your chats show up here.",
] as const;

const RETICLE = 180;
const CORNER = 28;

const styles = StyleSheet.create({
  content: { paddingHorizontal: spacing.xl, gap: spacing.md },
  steps: { gap: spacing.md },
  step: { flexDirection: "row", alignItems: "flex-start", gap: spacing.md },
  stepNumber: {
    width: 24,
    height: 24,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
  stepDigit: { fontWeight: "600", fontVariant: ["tabular-nums"] },
  reticle: { width: RETICLE, height: RETICLE },
  corner: { position: "absolute", width: CORNER, height: CORNER },
  cornerTop: { top: 0, borderTopWidth: 3 },
  cornerBottom: { bottom: 0, borderBottomWidth: 3 },
  cornerLeft: { left: 0, borderLeftWidth: 3, borderTopLeftRadius: 6, borderBottomLeftRadius: 6 },
  cornerRight: {
    right: 0,
    borderRightWidth: 3,
    borderTopRightRadius: 6,
    borderBottomRightRadius: 6,
  },
  hero: { gap: spacing.md, marginBottom: spacing.sm },
  mark: {
    width: 56,
    height: 56,
    borderRadius: radius.float,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: spacing.xs,
  },
  camera: {
    width: "100%",
    aspectRatio: 1.15,
    borderRadius: radius.composer + 6,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
    marginVertical: spacing.sm,
  },
  cameraAsk: { alignItems: "center", gap: spacing.lg, padding: spacing.xl },
  centerText: { textAlign: "center" },
  busy: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center" },
  caption: { fontWeight: "500" },
  pasteRow: { flexDirection: "row", gap: spacing.sm, alignItems: "center" },
  input: {
    flex: 1,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    minHeight: 44,
  },
  error: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  flex: { flex: 1 },
});
