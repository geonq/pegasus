import type { DesktopAppState, SessionRecord, WorkspaceRecord } from "./types.ts";

/**
 * A change to the phone's DesktopAppState: the desktop sends one whole state when a stream opens,
 * then only what changed (apps/desktop/contracts/state-patch.ts `diffDesktopState`, which this
 * mirrors; mobile-wire-types.check.ts keeps the two shapes in step). A patch applies only on the
 * state it was diffed against (`baseRevision`); anything else means pull the whole state.
 */
export interface StatePatch {
  readonly version: 1;
  readonly sequence: number;
  readonly baseRevision: number;
  readonly revision: number;
  readonly set: Readonly<Record<string, unknown>>;
  readonly maps: Readonly<
    Record<
      string,
      { readonly set: Readonly<Record<string, unknown>>; readonly del: readonly string[] }
    >
  >;
  readonly workspaces?: {
    readonly order: readonly string[];
    readonly upserts: readonly {
      readonly id: string;
      readonly record?: Omit<WorkspaceRecord, "sessions">;
      readonly sessionOrder?: readonly string[];
      readonly sessions: readonly SessionRecord[];
    }[];
  };
}

type Json = Record<string, unknown>;

/** The state after `patch`, or null when it does not fit `state` (the caller pulls getState). */
export function applyStatePatch(
  state: DesktopAppState | null,
  patch: StatePatch,
): DesktopAppState | null {
  if (patch.version !== 1 || !state || state.revision !== patch.baseRevision) return null;
  const result: Json = { ...(state as unknown as Json), ...patch.set };
  for (const [key, entries] of Object.entries(patch.maps)) {
    const map: Json = { ...((result[key] as Json | undefined) ?? {}) };
    Object.assign(map, entries.set);
    for (const entryKey of entries.del) delete map[entryKey];
    result[key] = map;
  }
  if (patch.workspaces) {
    const byId = new Map(state.workspaces.map((workspace) => [workspace.id, workspace]));
    for (const upsert of patch.workspaces.upserts) {
      const old = byId.get(upsert.id);
      const base = upsert.record ?? old;
      if (!base) continue;
      const sessionsById = new Map((old?.sessions ?? []).map((session) => [session.id, session]));
      for (const session of upsert.sessions) sessionsById.set(session.id, session);
      const order = upsert.sessionOrder ?? old?.sessions.map((session) => session.id) ?? [];
      const sessions = order
        .map((id) => sessionsById.get(id))
        .filter((session): session is SessionRecord => session !== undefined);
      // Untouched rows keep their identity, so memoized list rows do not re-render.
      const same =
        old !== undefined &&
        sessions.length === old.sessions.length &&
        sessions.every((session, index) => session === old.sessions[index]);
      byId.set(upsert.id, { ...base, sessions: same ? old.sessions : sessions } as WorkspaceRecord);
    }
    result.workspaces = patch.workspaces.order
      .map((id) => byId.get(id))
      .filter((workspace): workspace is WorkspaceRecord => workspace !== undefined);
  }
  result.revision = patch.revision;
  return result as unknown as DesktopAppState;
}
