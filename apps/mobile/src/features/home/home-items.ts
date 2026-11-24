import type { ChatRow, HomeSection } from "../../api/chats.ts";

/** Palette keys a section icon may be tinted with. */
export type HeaderTint = "warning" | "success" | "accentText";

export type HomeItem =
  | {
      readonly kind: "header";
      readonly key: string;
      readonly title: string;
      /** SF Symbol before the title (status sections only). */
      readonly icon?:
        | "exclamationmark.circle.fill"
        | "circle.dotted"
        | "pin.fill"
        | "folder"
        | "circle.fill"
        | "magnifyingglass";
      readonly tint?: HeaderTint;
      /** Chats in the section; 0 hides the number. */
      readonly count: number;
      /** Set on a project's header: the project its + starts a chat in. */
      readonly workspaceId?: string;
    }
  | {
      readonly kind: "chat";
      readonly key: string;
      readonly row: ChatRow;
      readonly showProject: boolean;
    }
  /** A project with no chats yet: one quiet row that starts one. */
  | {
      readonly kind: "placeholder";
      readonly key: string;
      readonly workspaceId: string;
      readonly projectName: string;
    }
  /** A long project folds after its newest chats; this row shows the rest (T3's "Show more"). */
  | {
      readonly kind: "more";
      readonly key: string;
      readonly sectionKey: string;
      readonly hidden: number;
    };

/** Sections where chats of several projects mix, so each row names its project. */
const MIXED = new Set(["needs-you", "working", "pinned", "results", "unread"]);

const ICONS: Record<string, Pick<Extract<HomeItem, { kind: "header" }>, "icon" | "tint">> = {
  "needs-you": { icon: "exclamationmark.circle.fill", tint: "warning" },
  working: { icon: "circle.dotted", tint: "success" },
  pinned: { icon: "pin.fill" },
  unread: { icon: "circle.fill", tint: "accentText" },
  results: { icon: "magnifyingglass" },
};

/** Chats a project shows before it folds the rest behind "Show n more". */
export const PROJECT_FOLD = 5;

/**
 * The home sections as one flat list for LegendList: a header, then its rows, or a placeholder for
 * a project with no chats at all (one whose chats all sit in Needs you or Working shows its header
 * only). A project with more than PROJECT_FOLD + 1 chats shows its newest PROJECT_FOLD and a "more"
 * row, unless its key is in `expanded`.
 */
export function homeItems(
  sections: readonly HomeSection[],
  expanded: ReadonlySet<string> = new Set(),
): HomeItem[] {
  const out: HomeItem[] = [];
  for (const section of sections) {
    const project = section.workspace;
    out.push({
      kind: "header",
      key: `h:${section.key}`,
      title: section.title,
      count: MIXED.has(section.key) ? section.rows.length : 0,
      ...(ICONS[section.key] ?? {}),
      ...(project ? { workspaceId: project.id } : {}),
    });
    if (project && section.noChats) {
      out.push({
        kind: "placeholder",
        key: `p:${project.id}`,
        workspaceId: project.id,
        projectName: project.name,
      });
      continue;
    }
    // Folding one chat behind a row would save nothing, so fold only from two hidden on.
    const folds = project && !expanded.has(section.key) && section.rows.length > PROJECT_FOLD + 1;
    const shown = folds ? section.rows.slice(0, PROJECT_FOLD) : section.rows;
    for (const row of shown) {
      out.push({
        kind: "chat",
        key: `${section.key}/${row.workspace.id}/${row.session.id}`,
        row,
        showProject: MIXED.has(section.key),
      });
    }
    if (folds) {
      out.push({
        kind: "more",
        key: `m:${section.key}`,
        sectionKey: section.key,
        hidden: section.rows.length - PROJECT_FOLD,
      });
    }
  }
  return out;
}
