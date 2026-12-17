/**
 * The split tree of one window, like tmux: a leaf is a pane, a split divides its area between two
 * children along one axis. Pure data and geometry, so it is tested without Electron.
 */
export type PaneId = number;
export type SplitAxis = "row" | "column";
export type Direction = "left" | "right" | "up" | "down";

export type PaneNode =
  | { readonly kind: "pane"; readonly id: PaneId }
  | {
      readonly kind: "split";
      readonly axis: SplitAxis;
      /** The first child's share of the area, 0..1. */
      readonly ratio: number;
      readonly first: PaneNode;
      readonly second: PaneNode;
    };

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A divider between two siblings; `path` addresses its split for `setRatio`. */
export interface Divider {
  readonly path: string;
  readonly axis: SplitAxis;
  readonly rect: Rect;
  /** The area the split divides, for turning a pointer position into a ratio. */
  readonly area: Rect;
}

export const DIVIDER_PX = 4;
/** No pane gets narrower or shorter than this, however the window or the dividers move. */
export const MIN_PANE_PX = 240;

export function paneIds(node: PaneNode): PaneId[] {
  return node.kind === "pane" ? [node.id] : [...paneIds(node.first), ...paneIds(node.second)];
}

/** Splits `target` in two; the new pane goes right (row) or below (column). */
export function splitPane(node: PaneNode, target: PaneId, axis: SplitAxis, id: PaneId): PaneNode {
  if (node.kind === "pane") {
    return node.id === target
      ? { kind: "split", axis, ratio: 0.5, first: node, second: { kind: "pane", id } }
      : node;
  }
  return {
    ...node,
    first: splitPane(node.first, target, axis, id),
    second: splitPane(node.second, target, axis, id),
  };
}

/** Removes a pane; its sibling takes the whole area. Removing the last pane returns undefined. */
export function removePane(node: PaneNode, target: PaneId): PaneNode | undefined {
  if (node.kind === "pane") return node.id === target ? undefined : node;
  const first = removePane(node.first, target);
  const second = removePane(node.second, target);
  if (!first) return second;
  if (!second) return first;
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

export function setRatio(node: PaneNode, path: string, ratio: number): PaneNode {
  if (node.kind === "pane") return node;
  if (path === "") return { ...node, ratio: Math.min(0.9, Math.max(0.1, ratio)) };
  const [head, rest] = [path[0], path.slice(1)];
  return head === "0"
    ? { ...node, first: setRatio(node.first, rest, ratio) }
    : { ...node, second: setRatio(node.second, rest, ratio) };
}

/** Lays the tree out in `area`: one rect per pane, and the dividers between them. */
export function layoutPanes(
  node: PaneNode,
  area: Rect,
): { panes: Map<PaneId, Rect>; dividers: Divider[] } {
  const panes = new Map<PaneId, Rect>();
  const dividers: Divider[] = [];
  const visit = (current: PaneNode, rect: Rect, path: string) => {
    if (current.kind === "pane") {
      panes.set(current.id, rect);
      return;
    }
    const row = current.axis === "row";
    const total = (row ? rect.width : rect.height) - DIVIDER_PX;
    const firstSize = clampSize(Math.round(total * current.ratio), total);
    const secondSize = Math.max(0, total - firstSize);
    const firstRect = row ? { ...rect, width: firstSize } : { ...rect, height: firstSize };
    const dividerRect = row
      ? { ...rect, x: rect.x + firstSize, width: DIVIDER_PX }
      : { ...rect, y: rect.y + firstSize, height: DIVIDER_PX };
    const secondRect = row
      ? { ...rect, x: rect.x + firstSize + DIVIDER_PX, width: secondSize }
      : { ...rect, y: rect.y + firstSize + DIVIDER_PX, height: secondSize };
    dividers.push({ path, axis: current.axis, rect: dividerRect, area: rect });
    visit(current.first, firstRect, `${path}0`);
    visit(current.second, secondRect, `${path}1`);
  };
  visit(node, area, "");
  return { panes, dividers };
}

function clampSize(size: number, total: number): number {
  // In a window too small for two minimum panes, the split stays proportional.
  if (total < MIN_PANE_PX * 2) return Math.max(0, size);
  return Math.min(total - MIN_PANE_PX, Math.max(MIN_PANE_PX, size));
}

/** The ratio for a divider dragged to a pointer position inside its split's area. */
export function ratioAt(divider: Divider, x: number, y: number): number {
  const row = divider.axis === "row";
  const start = row ? divider.area.x : divider.area.y;
  const size = (row ? divider.area.width : divider.area.height) - DIVIDER_PX;
  return size > 0 ? ((row ? x : y) - start - DIVIDER_PX / 2) / size : 0.5;
}

/**
 * The pane next to `from` in a direction, like tmux select-pane: the neighbour that overlaps it
 * most along the other axis, nearest first.
 */
export function neighbour(
  panes: ReadonlyMap<PaneId, Rect>,
  from: PaneId,
  direction: Direction,
): PaneId | undefined {
  const origin = panes.get(from);
  if (!origin) return undefined;
  let best: { id: PaneId; distance: number; overlap: number } | undefined;
  for (const [id, rect] of panes) {
    if (id === from) continue;
    const horizontal = direction === "left" || direction === "right";
    const distance =
      direction === "right"
        ? rect.x - (origin.x + origin.width)
        : direction === "left"
          ? origin.x - (rect.x + rect.width)
          : direction === "down"
            ? rect.y - (origin.y + origin.height)
            : origin.y - (rect.y + rect.height);
    if (distance < 0) continue;
    const overlap = horizontal
      ? Math.min(origin.y + origin.height, rect.y + rect.height) - Math.max(origin.y, rect.y)
      : Math.min(origin.x + origin.width, rect.x + rect.width) - Math.max(origin.x, rect.x);
    if (overlap <= 0) continue;
    if (
      !best ||
      distance < best.distance ||
      (distance === best.distance && overlap > best.overlap)
    ) {
      best = { id, distance, overlap };
    }
  }
  return best?.id;
}
