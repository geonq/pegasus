import { useEffect, useState } from "react";
import { AccessibilityInfo, AppState, StyleSheet, View } from "react-native";
// Only the pure geometry: the engine's paint helpers need a 2D canvas, which React Native lacks.
import { MODE_FRAMES, resolvePreset, type OrbState } from "thinking-orbs/engine";
import { useScheme } from "../theme";
import { ORB_PRESET_SIZE, orbStyles } from "./orb-frame";

export type { OrbState };

type Listener = (seconds: number) => void;
const listeners = new Set<Listener>();
let handle: number | null = null;
let lastTick = 0;
// shortcut: every orb re-renders its Views from React state at ~30 fps; move the frame onto the UI
// thread (Reanimated worklet, the engine is worklet-safe) if many orbs ever show at once.
const FRAME_MS = 32;

function tick(now: number) {
  handle = requestAnimationFrame(tick);
  if (now - lastTick < FRAME_MS) return;
  lastTick = now;
  for (const listener of listeners) listener(now / 1000);
}

/** One requestAnimationFrame loop for every orb on screen; it stops when the last one leaves. */
function subscribeOrbClock(listener: Listener): () => void {
  listeners.add(listener);
  if (handle === null) handle = requestAnimationFrame(tick);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && handle !== null) {
      cancelAnimationFrame(handle);
      handle = null;
    }
  };
}

/** Orbs hold still under Reduce Motion and while the app is in the background. */
function useOrbMotionPaused(): boolean {
  const [reduceMotion, setReduceMotion] = useState(false);
  const [active, setActive] = useState(AppState.currentState === "active");
  useEffect(() => {
    let mounted = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => mounted && setReduceMotion(enabled))
      .catch(() => undefined);
    const motion = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduceMotion);
    const app = AppState.addEventListener("change", (next) => setActive(next === "active"));
    return () => {
      mounted = false;
      motion.remove();
      app.remove();
    };
  }, []);
  return reduceMotion || !active;
}

/**
 * The desktop's thinking orb (apps/desktop/src/app/activity-indicator.tsx), drawn with plain Views:
 * the same engine frame, the same ink (mirrored on dark), the same state names. Decorative; the
 * row or pill next to it says what is happening.
 */
export function StateOrb({
  state,
  size = 20,
  paused: requestedPause = false,
}: {
  readonly state: OrbState;
  readonly size?: 16 | 20;
  readonly paused?: boolean;
}) {
  const dark = useScheme() === "dark";
  const paused = useOrbMotionPaused() || requestedPause;
  const [seconds, setSeconds] = useState(() => performance.now() / 1000);
  useEffect(() => (paused ? undefined : subscribeOrbClock(setSeconds)), [paused]);
  const { mode, speed, opts } = resolvePreset(state, ORB_PRESET_SIZE);
  const frame = MODE_FRAMES[mode](ORB_PRESET_SIZE, seconds * speed, opts);
  const { dots, lines } = orbStyles(frame, dark, size / ORB_PRESET_SIZE);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={{ width: size, height: size }}
    >
      {lines.map((line, index) => (
        <View key={`l${index}`} style={[styles.mark, line]} />
      ))}
      {dots.map((dot, index) => (
        <View key={`d${index}`} style={[styles.mark, dot]} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({ mark: { position: "absolute" } });
