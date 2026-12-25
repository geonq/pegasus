import { BlurView } from "expo-blur";
import { useEffect, useState, type ReactNode } from "react";
import { AccessibilityInfo, StyleSheet, View } from "react-native";
import { material, usePalette, useScheme } from "../theme";

export function useReduceTransparency(): boolean {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    let live = true;
    AccessibilityInfo.isReduceTransparencyEnabled()
      .then((value) => {
        if (live) setReduce(value);
      })
      .catch(() => undefined);
    const subscription = AccessibilityInfo.addEventListener("reduceTransparencyChanged", setReduce);
    return () => {
      live = false;
      subscription.remove();
    };
  }, []);
  return reduce;
}

/**
 * The one floating material (the desktop composer's glass: a light tint over blur and
 * saturate), as a fill layer: put it first inside a view with a radius and overflow hidden.
 * Reduce Transparency turns it into the solid elevated surface, like the desktop's media query.
 * A top hairline catches the light, as on the desktop's composer.
 */
export function GlassFill({ radius }: { readonly radius: number }) {
  const palette = usePalette();
  const scheme = useScheme();
  const reduce = useReduceTransparency();
  return (
    <View
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, { borderRadius: radius, overflow: "hidden" }]}
    >
      {reduce ? (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: palette.surfaceElevated }]} />
      ) : (
        <>
          <BlurView
            intensity={material.blur}
            style={StyleSheet.absoluteFill}
            tint={
              scheme === "dark" ? "systemUltraThinMaterialDark" : "systemUltraThinMaterialLight"
            }
          />
          <View
            style={[
              StyleSheet.absoluteFill,
              {
                backgroundColor: material[scheme].limit,
                mixBlendMode: scheme === "dark" ? "darken" : "lighten",
              },
            ]}
          />
          <View style={[StyleSheet.absoluteFill, { backgroundColor: material[scheme].fill }]} />
        </>
      )}
      <View
        style={[
          styles.highlight,
          {
            backgroundColor: material[scheme].highlight,
            left: radius,
            right: radius,
          },
        ]}
      />
    </View>
  );
}

/** Glass pinned to the top of a screen: content scrolls under it and pads its start by the height. */
export function GlassHeader({
  onHeight,
  children,
}: {
  readonly onHeight: (height: number) => void;
  readonly children: ReactNode;
}) {
  return (
    <View onLayout={(event) => onHeight(event.nativeEvent.layout.height)} style={styles.header}>
      <GlassFill radius={0} />
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  header: { position: "absolute", top: 0, left: 0, right: 0, zIndex: 2 },
  highlight: { position: "absolute", top: 0, height: StyleSheet.hairlineWidth },
});
