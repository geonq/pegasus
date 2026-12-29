import { useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { DesktopAppState, SessionRecord } from "../../../contracts/desktop-state";
import { StateOrb } from "../../app/activity-indicator";
import { versionedModelLabel } from "../conversation/composer-commands";

export interface SessionTarget {
  readonly workspaceId: string;
  readonly sessionId: string;
}

export interface AgentCard {
  readonly key: string;
  readonly title: string;
  readonly status: string;
  readonly target: SessionTarget;
  readonly parentKey?: string;
  readonly role?: string;
  readonly model?: string;
  readonly step?: string;
  readonly runningSince?: string;
  readonly files: readonly string[];
  readonly workspaceName: string;
  readonly workspacePath: string;
  readonly updatedAt: number;
}

const STATUS_LABEL: Record<string, string> = {
  running: "Working",
  queued: "Queued",
  waiting: "Waiting",
  failed: "Failed",
  complete: "Done",
  idle: "Idle",
};
const RANK: Record<string, number> = {
  running: 0,
  waiting: 1,
  queued: 2,
  failed: 3,
  complete: 4,
  idle: 5,
};
const ACTIVE = new Set(["running", "waiting", "queued"]);
const NEEDS_ATTENTION = new Set([...ACTIVE, "failed"]);
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
// A failure older than this no longer needs attention: it drops from Active into its project.
const STALE_FAILURE_MS = 24 * 60 * 60 * 1000;
/** "deepseek/deepseek-v4.1-flash" reads as "deepseek-v4.1-flash": the provider is noise here. */
const shortModel = (model: string | undefined) =>
  model ? versionedModelLabel(model, model) : undefined;
const ROLE = /\[(?:PI|HERMES)_CHILD_ROLE=(\w+)\]/i;
const keyOf = (target: SessionTarget) => `${target.workspaceId}/${target.sessionId}`;

/**
 * Who is working on what: every agent with its parent chat, role, model, current step and the
 * files it changed. Children come from the orchestration owner; a chat counts when it works, failed,
 * or started agents.
 */
export function agentCards(snapshot: DesktopAppState): AgentCard[] {
  const sessions = new Map<
    string,
    { session: SessionRecord; workspaceName: string; workspacePath: string; workspaceId: string }
  >();
  for (const workspace of snapshot.workspaces) {
    for (const session of workspace.sessions) {
      sessions.set(`${workspace.id}/${session.id}`, {
        session,
        workspaceName: workspace.name,
        workspacePath: workspace.path,
        workspaceId: workspace.id,
      });
    }
  }
  const card = (
    key: string,
    extra: Partial<AgentCard> & Pick<AgentCard, "title" | "status" | "target">,
  ): AgentCard => {
    const entry = sessions.get(key);
    return {
      key,
      files: entry?.session.touchedFiles ?? [],
      workspaceName: entry?.workspaceName ?? "",
      workspacePath: entry?.workspacePath ?? "",
      updatedAt: Date.parse(entry?.session.updatedAt ?? "") || 0,
      ...(entry?.session.config?.modelId ? { model: entry.session.config.modelId } : {}),
      ...(entry?.session.currentStep ? { step: entry.session.currentStep } : {}),
      ...(entry?.session.runningSince && entry.session.status === "running"
        ? { runningSince: entry.session.runningSince }
        : {}),
      ...extra,
    };
  };
  const children = snapshot.orchestrationChildren.map((child) => {
    const target = { workspaceId: child.childWorkspaceId, sessionId: child.childSessionId };
    const role = child.role ?? ROLE.exec(child.goal)?.[1]?.toLowerCase();
    return card(keyOf(target), {
      title: child.title,
      status: child.status,
      target,
      parentKey: `${child.parentWorkspaceId}/${child.parentSessionId}`,
      ...(role ? { role } : {}),
    });
  });
  const childKeys = new Set(children.map((child) => child.key));
  const parentKeys = new Set(children.map((child) => child.parentKey!));
  const threads = [...sessions.entries()]
    .filter(
      ([key, { session }]) =>
        !childKeys.has(key) &&
        !session.archivedAt &&
        (session.status !== "idle" || parentKeys.has(key)),
    )
    .map(([key, { session, workspaceId }]) =>
      card(key, {
        title: session.title,
        status: session.status,
        target: { workspaceId, sessionId: session.id },
      }),
    );
  return [...threads, ...children];
}

/**
 * Agents that are working or failed, grouped by the folder (relative to their project) their changes
 * landed in. Finished agents are left out: they cannot collide any more. `active` counts the agents
 * still working there; two or more is a likely conflict.
 */
export function agentAreas(cards: readonly AgentCard[]): {
  readonly area: string;
  readonly agents: readonly AgentCard[];
  readonly active: number;
}[] {
  const byArea = new Map<string, AgentCard[]>();
  for (const agent of cards.filter((card) => NEEDS_ATTENTION.has(card.status))) {
    for (const area of new Set(agent.files.map((file) => areaOf(file, agent.workspacePath)))) {
      byArea.set(area, [...(byArea.get(area) ?? []), agent]);
    }
  }
  return [...byArea.entries()]
    .map(([area, agents]) => ({
      area,
      agents,
      active: agents.filter((agent) => ACTIVE.has(agent.status)).length,
    }))
    .sort(
      (a, b) =>
        b.active - a.active || b.agents.length - a.agents.length || a.area.localeCompare(b.area),
    );
}

/** The folder a change belongs to: its first two folders below the project, or the project root. */
function areaOf(file: string, workspacePath: string): string {
  const path = file.replaceAll("\\", "/");
  const root = workspacePath.replaceAll("\\", "/").replace(/\/+$/, "");
  const relative =
    root && path.toLowerCase().startsWith(`${root.toLowerCase()}/`)
      ? path.slice(root.length + 1)
      : path;
  const folders = relative
    .split("/")
    .filter((part) => part && part !== ".")
    .slice(0, -1);
  return folders.length ? folders.slice(0, 2).join("/") : "(project root)";
}

function elapsed(since: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(since)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function VirtualAgentList({
  items,
  renderItem,
}: {
  readonly items: readonly AgentCard[];
  readonly renderItem: (item: AgentCard, style: CSSProperties) => ReactNode;
}) {
  const parentRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 52,
    overscan: 8,
  });

  return (
    <div ref={parentRef} className="agents-panel__virtual-list">
      <div className="agents-panel__list" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((item) => (
          <div
            key={items[item.index]!.key}
            ref={virtualizer.measureElement}
            data-index={item.index}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              transform: `translateY(${item.start}px)`,
            }}
          >
            {renderItem(items[item.index]!, {})}
          </div>
        ))}
      </div>
    </div>
  );
}

export function AgentsPanel({
  snapshot,
  onSelect,
  onStop,
}: {
  readonly snapshot: DesktopAppState;
  readonly onSelect: (target: SessionTarget) => void;
  readonly onStop?: (target: SessionTarget) => void;
}) {
  const [view, setView] = useState<"team" | "areas">("team");
  const [showOlder, setShowOlder] = useState<ReadonlySet<string>>(new Set());
  const [now, setNow] = useState(() => Date.now());
  const cards = agentCards(snapshot).sort((a, b) => (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9));
  const working = cards.filter(
    (card) => card.status === "running" || card.status === "waiting",
  ).length;
  const queued = cards.filter((card) => card.status === "queued").length;
  const anyRunning = cards.some((card) => card.runningSince);
  useEffect(() => {
    if (!anyRunning) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [anyRunning]);

  const byKey = new Set(cards.map((card) => card.key));
  // A child whose parent is not listed stands at the top level.
  const roots = cards.filter((card) => !card.parentKey || !byKey.has(card.parentKey));
  const childrenOf = (key: string) => cards.filter((card) => card.parentKey === key);
  const areas = agentAreas(cards);

  // A chat with its agents is one tree; it stays on top while anything in it is working or failed.
  const subtree = (card: AgentCard, depth = 0): AgentCard[] => [
    card,
    ...(depth < 4 ? childrenOf(card.key).flatMap((child) => subtree(child, depth + 1)) : []),
  ];
  const trees = roots.map((root) => ({ root, members: subtree(root) }));
  const activeTrees = trees.filter(({ members }) =>
    members.some(
      (member) =>
        ACTIVE.has(member.status) ||
        (member.status === "failed" && now - member.updatedAt < STALE_FAILURE_MS),
    ),
  );
  const finishedByProject = new Map<string, { root: AgentCard; newest: number }[]>();
  for (const { root, members } of trees) {
    if (activeTrees.some((tree) => tree.root === root)) continue;
    const project = root.workspaceName || "Other";
    finishedByProject.set(project, [
      ...(finishedByProject.get(project) ?? []),
      { root, newest: Math.max(...members.map((member) => member.updatedAt)) },
    ]);
  }
  const projects = [...finishedByProject.entries()]
    .map(([project, items]) => ({ project, items: items.sort((a, b) => b.newest - a.newest) }))
    .sort((a, b) => b.items[0]!.newest - a.items[0]!.newest);

  const renderCard = (card: AgentCard, depth: number) => (
    <div key={card.key}>
      <div
        className="agents-panel__card"
        data-depth={depth}
        data-testid="agents-panel-card"
        data-status={card.status}
      >
        <button className="agents-panel__row" type="button" onClick={() => onSelect(card.target)}>
          {ACTIVE.has(card.status) ? (
            <StateOrb state="working" />
          ) : (
            <span
              aria-hidden="true"
              className={`agents-panel__dot agents-panel__dot--${card.status}`}
            />
          )}
          <span className="agents-panel__text">
            <span className="agents-panel__title" title={card.title}>
              {card.title}
            </span>
            {ACTIVE.has(card.status) || !card.parentKey ? (
              <span className="agents-panel__detail">
                {[
                  card.role,
                  shortModel(card.model),
                  card.parentKey ? undefined : card.workspaceName,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            ) : null}
            {card.step && ACTIVE.has(card.status) ? (
              <span className="agents-panel__step">{card.step}</span>
            ) : null}
          </span>
          <span className="agents-panel__status">
            {STATUS_LABEL[card.status] ?? card.status}
            {card.runningSince ? ` · ${elapsed(card.runningSince, now)}` : ""}
          </span>
        </button>
        {card.status === "running" && onStop ? (
          <button
            type="button"
            className="agents-panel__stop"
            onClick={() => onStop(card.target)}
            aria-label={`Stop ${card.title}`}
          >
            Stop
          </button>
        ) : null}
      </div>
      {depth < 4 ? renderChildren(card.key, depth + 1) : null}
    </div>
  );

  // Children still working (or failed) stay in view; finished ones fold into one "N done" line,
  // so a chat with many finished agents is one short block instead of a wall of rows.
  const renderChildren = (key: string, depth: number) => {
    const kids = childrenOf(key);
    if (!kids.length) return null;
    const open = kids.filter((kid) => NEEDS_ATTENTION.has(kid.status));
    const done = kids.filter((kid) => !NEEDS_ATTENTION.has(kid.status));
    return (
      <div className="agents-panel__list agents-panel__children">
        {open.map((kid) => renderCard(kid, depth))}
        {done.length ? (
          <details className="agents-panel__done agents-panel__done--nested">
            <summary>{done.length} done</summary>
            <div className="agents-panel__list">{done.map((kid) => renderCard(kid, depth))}</div>
          </details>
        ) : null}
      </div>
    );
  };

  return (
    <div className="agents-panel">
      <div className="agents-panel__head">
        <p className="agents-panel__summary" aria-live="polite">
          {working ? `${working} working` : "Nothing is working"}
          {queued ? ` · ${queued} queued` : ""}
          {cards.length ? ` · ${cards.length} total` : ""}
        </p>
        <div className="agents-panel__views" role="tablist" aria-label="Agents view">
          <button
            type="button"
            role="tab"
            aria-selected={view === "team"}
            onClick={() => setView("team")}
          >
            Team
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "areas"}
            onClick={() => setView("areas")}
          >
            By area
          </button>
        </div>
      </div>
      {view === "team" ? (
        <>
          {activeTrees.length ? (
            <section className="agents-panel__group" data-testid="agents-panel-active">
              <h3 className="agents-panel__heading">Active · {activeTrees.length}</h3>
              <VirtualAgentList
                items={activeTrees.map(({ root }) => root)}
                renderItem={(root) => renderCard(root, 0)}
              />
            </section>
          ) : null}
          {projects.map(({ project, items }) => {
            const recent = items.filter(({ newest }) => now - newest < WEEK_MS);
            const older = items.length - recent.length;
            const shown = showOlder.has(project) ? items : recent;
            return (
              <section key={project} className="agents-panel__group">
                <h3 className="agents-panel__heading">
                  {project} · {items.length}
                </h3>
                <details className="agents-panel__done">
                  <summary>{items.length} done</summary>
                  <VirtualAgentList
                    items={shown.map(({ root }) => root)}
                    renderItem={(root) => renderCard(root, 0)}
                  />
                  {older > 0 && !showOlder.has(project) ? (
                    <button
                      type="button"
                      className="agents-panel__more"
                      onClick={() => setShowOlder(new Set([...showOlder, project]))}
                    >
                      Show older ({older})
                    </button>
                  ) : null}
                </details>
              </section>
            );
          })}
        </>
      ) : areas.length === 0 ? (
        <p className="agents-panel__summary">No active agents are changing files.</p>
      ) : (
        <ul className="agents-panel__areas" data-testid="agents-panel-areas">
          {areas.map(({ area, agents, active }) => (
            <li
              key={area}
              className={`agents-panel__area ${active > 1 ? "agents-panel__area--overlap" : ""}`}
            >
              <div className="agents-panel__area-name">
                {area}
                {active > 1 ? (
                  <span className="agents-panel__overlap">
                    {active} active agents are editing this folder
                  </span>
                ) : null}
              </div>
              <ul className="agents-panel__area-agents">
                {agents.map((agent) => (
                  <li key={agent.key}>
                    <button
                      type="button"
                      className="agents-panel__chip"
                      onClick={() => onSelect(agent.target)}
                    >
                      {agent.title}
                    </button>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
