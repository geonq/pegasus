import { useLayoutEffect, useRef } from "react";

/** Gap kept between a dropdown and the window edge, in CSS pixels. */
const EDGE = 8;
/** Gap between a trigger and its dropdown. */
const GAP = 6;

type Box = {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
};

export type DropdownSide = "above" | "below";

/**
 * Where a dropdown of `size` opened from `anchor` must sit so it stays inside the window: on the
 * preferred side when it fits, else on the side where it fits, else on the roomier side with its
 * height capped (its list scrolls). Horizontally it lines up with the anchor and is clamped to
 * the window. `offset` is from the window's top for "below" and from its bottom for "above", so a
 * list that shrinks while filtering stays attached to its trigger.
 */
export function placeDropdown(
  anchor: Box,
  size: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
  prefer: DropdownSide,
  align: "start" | "end" = "start",
): { side: DropdownSide; offset: number; left: number; maxHeight: number } {
  const room = {
    above: Math.max(0, anchor.top - GAP - EDGE),
    below: Math.max(0, viewport.height - EDGE - anchor.bottom - GAP),
  };
  const other: DropdownSide = prefer === "above" ? "below" : "above";
  const side =
    size.height <= room[prefer]
      ? prefer
      : size.height <= room[other] || room[other] > room[prefer]
        ? other
        : prefer;
  const wanted = align === "start" ? anchor.left : anchor.right - size.width;
  return {
    side,
    offset: side === "below" ? anchor.bottom + GAP : viewport.height - anchor.top + GAP,
    left: Math.max(EDGE, Math.min(wanted, viewport.width - size.width - EDGE)),
    maxHeight: room[side],
  };
}

/**
 * Keeps an open dropdown inside the window. It is `position: fixed` (see
 * model-selector-panel.css), so no scrolling or clipping ancestor cuts it off, and it stays in its
 * trigger's DOM so click-outside checks and scoped selectors still work. The anchor is the
 * dropdown's parent element. Pass a key that changes whenever a different dropdown opens.
 */
export function useAnchoredDropdown<T extends HTMLElement>(
  openKey: string | false,
  prefer: DropdownSide,
  align: "start" | "end" = "start",
) {
  const ref = useRef<T | null>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    const anchor = node?.parentElement;
    if (!openKey || !node || !anchor) return undefined;
    const place = () => {
      // Measure at the stylesheet's own size and cap, then cap again by the room on the chosen side.
      node.style.maxHeight = "";
      node.style.left = "0px";
      const cssMax =
        Number.parseFloat(getComputedStyle(node).maxHeight) || Number.POSITIVE_INFINITY;
      const placed = placeDropdown(
        anchor.getBoundingClientRect(),
        { width: node.offsetWidth, height: node.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight },
        prefer,
        align,
      );
      node.dataset.side = placed.side;
      node.style.left = `${placed.left}px`;
      node.style.top = placed.side === "below" ? `${placed.offset}px` : "auto";
      node.style.bottom = placed.side === "above" ? `${placed.offset}px` : "auto";
      node.style.maxHeight = `${Math.min(cssMax, placed.maxHeight)}px`;
    };
    // why: a scrolled container moves the trigger; the dropdown follows it. Its own list scrolling
    // moves nothing, and re-measuring would lift the height cap and snap that list to the top.
    const follow = (event: Event) => {
      if (!(event.target instanceof Node && node.contains(event.target))) place();
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", follow, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", follow, true);
    };
  }, [openKey, prefer, align]);
  return ref;
}
