// why: "inactive" is visible and painting (frame and input timings are real) but never takes focus, so
// perf runs on the owner's PC do not pull them out of a fullscreen app.
export type AppTestMode = "foreground" | "background" | "inactive" | undefined;

export function resolveAppTestMode(value: string | undefined): AppTestMode {
  return value === "foreground" || value === "background" || value === "inactive"
    ? value
    : undefined;
}
