import type { TranscriptItem } from "../../api/types";

/** The orb states the desktop shows for a running chat (contracts/agent-activity.ts). */
export type AgentActivityState = "solving" | "listening" | "searching" | "connecting" | "composing";

/** The desktop's activityForTool, same patterns. */
export function activityForTool(toolName: string): AgentActivityState {
  if (
    /(?:web|browser|browse|internet|fetch_url|search_query|tavily|brave_search|exa_search)/i.test(
      toolName,
    )
  )
    return "searching";
  if (/(?:ask_user|question|confirm|approval|listen)/i.test(toolName)) return "listening";
  return "connecting";
}

/**
 * The desktop's activityForTranscript for the current turn. The phone's wire has no
 * `activityState` on activity rows, so only the running tool and the reply text decide.
 */
export function activityForTranscript(items: readonly TranscriptItem[]): AgentActivityState {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!item) continue;
    if (item.kind === "message" && "role" in item && item.role === "user") break;
    if (item.kind === "tool" && "status" in item && item.status === "running")
      return activityForTool(item.toolName);
  }
  const last = items.at(-1);
  return last?.kind === "message" && "role" in last && last.role === "assistant" && last.text
    ? "composing"
    : "solving";
}
