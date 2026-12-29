import type { SessionDriverEvent, SessionRef } from "@pi-gui/session-driver";

const ACTIVITY_NAME = /^[a-zA-Z0-9_.:/-]{1,120}$/;

export function thinkingEvents(
  update: { readonly delta?: unknown; readonly toolActivity?: unknown },
  sessionRef: SessionRef,
  timestamp: string,
): SessionDriverEvent[] {
  const { delta, toolActivity } = update;
  const events: SessionDriverEvent[] = [];
  if (typeof toolActivity === "string" && ACTIVITY_NAME.test(toolActivity)) {
    events.push({ type: "assistantActivity", sessionRef, timestamp, toolName: toolActivity });
  }
  if (typeof delta === "string" && delta.length > 0) {
    events.push({ type: "assistantThinkingDelta", sessionRef, timestamp, text: delta });
  }
  return events;
}
