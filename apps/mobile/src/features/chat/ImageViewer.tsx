import { Image, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { IconButton, Icon, Layer } from "../../ui";
import { spacing, text, usePalette } from "../../theme";
import type { MessageImage } from "./wire";

/**
 * A sent photo full screen on the media surface, like T3's image preview. It slides up as a Layer (fades
 * under Reduce Motion); Close sits in thumb reach of the top corner. Pinch zoom is not here.
 */
export function ImageViewer({
  image,
  onClose,
}: {
  readonly image: MessageImage | null;
  readonly onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const palette = usePalette();
  return (
    <Layer dark visible={image !== null}>
      {image ? (
        <View style={styles.page}>
          <View style={[styles.bar, { paddingTop: insets.top + spacing.xs }]}>
            <Text
              numberOfLines={1}
              style={[text.subheadline, styles.name, { color: palette.mediaForegroundMuted }]}
            >
              {image.name ?? "Photo"}
            </Text>
            <IconButton
              accessibilityLabel="Close photo"
              icon={
                <Icon color={palette.mediaForeground} name="xmark" size={15} weight="semibold" />
              }
              onPress={onClose}
            />
          </View>
          <Image
            accessibilityIgnoresInvertColors
            accessibilityLabel={image.name ?? "Attached photo"}
            resizeMode="contain"
            source={{ uri: image.uri }}
            style={[styles.image, { marginBottom: insets.bottom }]}
          />
        </View>
      ) : null}
    </Layer>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm,
  },
  name: { flex: 1 },
  image: { flex: 1, width: "100%" },
});
