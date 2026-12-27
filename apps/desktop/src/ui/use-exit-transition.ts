import { useEffect, useState } from "react";

export type ExitPhase = "idle" | "opening" | "closing";

/** Keeps a panel mounted while its closing animation runs. Changes made while not enabled are instant. */
export function useExitTransition(open: boolean, enabled: boolean, durationMs: number) {
  const [state, setState] = useState<{ open: boolean; enabled: boolean; phase: ExitPhase }>({
    open,
    enabled,
    phase: "idle",
  });
  if (state.open !== open || state.enabled !== enabled) {
    const animates = enabled && state.enabled;
    setState({ open, enabled, phase: animates ? (open ? "opening" : "closing") : "idle" });
  }
  const { phase } = state;
  useEffect(() => {
    if (phase === "idle") return;
    const timer = setTimeout(() => setState((s) => ({ ...s, phase: "idle" })), durationMs);
    return () => clearTimeout(timer);
  }, [phase, durationMs]);
  return { mounted: open || phase === "closing", phase };
}
