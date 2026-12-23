import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { fetchAtlas, type AtlasMap } from "../api/atlas";
import type { RootStackParamList } from "../navigation";
import { usePegasus, usePegasusStore } from "../state/PegasusProvider";
import { spacing, text, usePalette } from "../theme";
import { BarButton, Skeleton, TopBar } from "../ui";

/**
 * The project map: the PC scans the folder and builds one offline page; the phone only shows it.
 * Needs a native build (react-native-webview is not in the Expo Go / OTA bundle).
 */
export function AtlasScreen({ route }: NativeStackScreenProps<RootStackParamList, "Atlas">) {
  const palette = usePalette();
  const pairing = usePegasus((view) => view.pairing);
  const store = usePegasusStore();
  const navigation = useNavigation();
  const [map, setMap] = useState<AtlasMap | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!pairing) return;
    const abort = new AbortController();
    fetchAtlas(pairing, route.params.workspaceId, abort.signal)
      .then(setMap)
      .catch((reason: unknown) => {
        if (!abort.signal.aborted)
          setError(reason instanceof Error ? reason.message : String(reason));
      })
      // why: building the map makes the PC read its state, which turns patches off for this phone.
      .finally(() => store.askForPatches());
    return () => abort.abort();
  }, [pairing, route.params.workspaceId, store]);

  return (
    <View style={[styles.screen, { backgroundColor: palette.background }]}>
      <TopBar
        back
        subtitle={map ? `${map.files} files` : "Built on your PC"}
        title="Map"
        trailing={
          <BarButton
            accessibilityLabel="Close"
            icon="xmark"
            onPress={() => navigation.goBack()}
            tone="filled"
          />
        }
      />
      {error ? (
        <Text
          accessibilityRole="alert"
          style={[text.subheadline, styles.note, { color: palette.dangerText }]}
        >
          {error}
        </Text>
      ) : map ? (
        <WebView
          // The page is self-contained; nothing it links to may replace it.
          onShouldStartLoadWithRequest={(request) =>
            request.url === "about:blank" || request.url.startsWith("data:")
          }
          originWhitelist={["about:*"]}
          source={{ html: map.html }}
          style={{ backgroundColor: palette.background }}
        />
      ) : (
        <View style={styles.note}>
          <Skeleton height={16} />
          <Text style={[text.footnote, { color: palette.textMuted }]}>
            Scanning the project on your PC…
          </Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  note: { padding: spacing.lg, gap: spacing.sm },
});
