import { expect, test } from "@playwright/test";
import {
  DIVIDER_PX,
  MIN_PANE_PX,
  layoutPanes,
  neighbour,
  paneIds,
  ratioAt,
  removePane,
  setRatio,
  splitPane,
  type PaneNode,
} from "../../electron/windows/pane-layout";

const area = { x: 0, y: 0, width: 1204, height: 800 };
const one: PaneNode = { kind: "pane", id: 1 };

test("split right then down gives three panes that tile the area", () => {
  const tree = splitPane(splitPane(one, 1, "row", 2), 2, "column", 3);
  expect(paneIds(tree)).toEqual([1, 2, 3]);
  const { panes, dividers } = layoutPanes(tree, area);
  expect(panes.get(1)).toEqual({ x: 0, y: 0, width: 600, height: 800 });
  expect(panes.get(2)).toEqual({ x: 604, y: 0, width: 600, height: 398 });
  expect(panes.get(3)).toEqual({ x: 604, y: 402, width: 600, height: 398 });
  expect(dividers.map((divider) => divider.path)).toEqual(["", "1"]);
});

test("closing a pane gives its sibling the whole area; closing the last leaves nothing", () => {
  const tree = splitPane(splitPane(one, 1, "row", 2), 2, "column", 3);
  const without3 = removePane(tree, 3);
  expect(without3 && paneIds(without3)).toEqual([1, 2]);
  expect(without3 && layoutPanes(without3, area).panes.get(2)?.height).toBe(800);
  expect(removePane(one, 1)).toBeUndefined();
});

test("a divider drag sets its split's ratio, clamped, and panes keep a minimum size", () => {
  const tree = splitPane(one, 1, "row", 2);
  const [divider] = layoutPanes(tree, area).dividers;
  expect(divider && ratioAt(divider, 902, 10)).toBeCloseTo(0.75, 2);
  const far = setRatio(tree, "", 0.99);
  expect(far.kind === "split" && far.ratio).toBe(0.9);
  const right = layoutPanes(far, area).panes.get(2);
  expect(right?.width).toBeGreaterThanOrEqual(MIN_PANE_PX);
  expect((right?.width ?? 0) + (layoutPanes(far, area).panes.get(1)?.width ?? 0)).toBe(
    area.width - DIVIDER_PX,
  );
});

test("moving focus picks the adjacent pane, nearest and most overlapping", () => {
  // 1 | 2 over 3
  const tree = splitPane(splitPane(one, 1, "row", 2), 2, "column", 3);
  const { panes } = layoutPanes(tree, area);
  expect(neighbour(panes, 1, "right")).toBe(2);
  expect(neighbour(panes, 3, "left")).toBe(1);
  expect(neighbour(panes, 2, "down")).toBe(3);
  expect(neighbour(panes, 3, "up")).toBe(2);
  expect(neighbour(panes, 1, "left")).toBeUndefined();
});
