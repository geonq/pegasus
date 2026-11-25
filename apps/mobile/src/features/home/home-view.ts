import { SECTION_TITLES, type ChatRow, type HomeSection } from "../../api/chats.ts";

/**
 * The home list's filters, after Orca's unread-only view (agent-list-model.ts:105) and T3's project
 * scope (ThreadListFilters.tsx): all chats, only what needs you, or only what has news. Pure, so node
 * tests it; it reshapes `buildHome`'s sections and never brings back a subagent row.
 */
export type HomeFilter = "all" | "needs-you" | "unread";

export interface HomeCounts {
  readonly needsYou: number;
  readonly working: number;
  readonly unread: number;
}

const rowKey = (row: ChatRow) => `${row.workspace.id}:${row.session.id}`;

/** The project a row belongs to: a worktree's chats count for its project, as in the sidebar. */
export function projectIdOf(row: ChatRow): string {
  return row.workspace.kind === "worktree" && row.workspace.rootWorkspaceId
    ? row.workspace.rootWorkspaceId
    : row.workspace.id;
}

function uniqueRows(sections: readonly HomeSection[]): ChatRow[] {
  const seen = new Set<string>();
  const rows: ChatRow[] = [];
  for (const section of sections) {
    for (const row of section.rows) {
      if (seen.has(rowKey(row))) continue;
      seen.add(rowKey(row));
      rows.push(row);
    }
  }
  return rows;
}

/** Counts for the filter chips and the header, from the unfiltered home. */
export function homeCounts(sections: readonly HomeSection[]): HomeCounts {
  const rows = uniqueRows(sections);
  return {
    needsYou: rows.filter((row) => row.section === "needs-you").length,
    working: rows.filter((row) => row.section === "working").length,
    unread: rows.filter((row) => row.session.hasUnseenUpdate).length,
  };
}

/** Chats with news the owner has not opened: the ones "Mark all read" clears. */
export function unreadRows(sections: readonly HomeSection[]): ChatRow[] {
  return uniqueRows(sections).filter((row) => row.session.hasUnseenUpdate);
}

/**
 * The sections a filter and an optional project scope leave. A scope keeps the status sections
 * (only its chats) and its own project section; "Needs you" and "Unread" are one flat section each,
 * newest first, so the owner sees exactly what the chip counted.
 */
export function filterHome(
  sections: readonly HomeSection[],
  filter: HomeFilter,
  projectId?: string | null,
): HomeSection[] {
  const scoped = projectId
    ? sections
        .filter((section) => !section.workspace || section.workspace.id === projectId)
        .map((section) => ({
          ...section,
          rows: section.rows.filter((row) => projectIdOf(row) === projectId),
        }))
        .filter((section) => section.workspace || section.rows.length > 0)
    : [...sections];
  if (filter === "all") return scoped;
  const rows = uniqueRows(scoped)
    .filter((row) =>
      filter === "needs-you" ? row.section === "needs-you" : row.session.hasUnseenUpdate,
    )
    .sort((a, b) => {
      const left = a.session.lastInteractedAt ?? a.session.updatedAt;
      const right = b.session.lastInteractedAt ?? b.session.updatedAt;
      return right.localeCompare(left) || a.session.title.localeCompare(b.session.title);
    });
  if (rows.length === 0) return [];
  return [
    filter === "needs-you"
      ? { key: "needs-you", title: SECTION_TITLES["needs-you"], rows }
      : { key: "unread", title: "Unread", rows },
  ];
}

export function scopedHomeCounts(
  sections: readonly HomeSection[],
  projectId?: string | null,
): HomeCounts {
  return homeCounts(projectId ? filterHome(sections, "all", projectId) : sections);
}
