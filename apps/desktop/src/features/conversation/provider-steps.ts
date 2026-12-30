const STEP_MARK = "▸ ";

export function providerSteps(text: string): readonly string[] {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.every((line) => line.startsWith(STEP_MARK))
    ? lines.map((line) => line.slice(STEP_MARK.length))
    : [];
}

export function providerStepsLabel(steps: readonly string[]): string | undefined {
  const latest = steps.at(-1);
  return latest && steps.length > 1 ? `${latest} (+${steps.length - 1} earlier)` : latest;
}
