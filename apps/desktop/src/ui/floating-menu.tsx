import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

/** Gap kept between a menu and the window edge, in CSS pixels. */
const EDGE = 8;
/** Gap between a button and the menu it opens. */
const GAP = 4;

/**
 * Where a menu of `size` opened at the pointer `at` must sit so it stays inside the viewport:
 * it opens down-right of the pointer and flips up or left when there is no room (like a native
 * context menu), then clamps to the window as a last resort.
 */
export function placeMenu(
  at: { readonly x: number; readonly y: number },
  size: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
): { readonly left: number; readonly top: number } {
  const clamp = (value: number, max: number) => Math.max(EDGE, Math.min(value, max));
  let left = at.x;
  if (left + size.width > viewport.width - EDGE) left = at.x - size.width;
  let top = at.y;
  if (top + size.height > viewport.height - EDGE) top = at.y - size.height;
  return {
    left: clamp(left, viewport.width - size.width - EDGE),
    top: clamp(top, viewport.height - size.height - EDGE),
  };
}

type Rect = {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
};

/**
 * Where a menu opened from a button must sit: below it with their right edges aligned, flipped
 * above it when there is no room below, then clamped to the window.
 */
export function placeMenuAtButton(
  button: Rect,
  size: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
): { readonly left: number; readonly top: number } {
  const clamp = (value: number, max: number) => Math.max(EDGE, Math.min(value, max));
  let top = button.bottom + GAP;
  if (top + size.height > viewport.height - EDGE) top = button.top - GAP - size.height;
  return {
    left: clamp(button.right - size.width, viewport.width - size.width - EDGE),
    top: clamp(top, viewport.height - size.height - EDGE),
  };
}

/**
 * Renders a menu into document.body at the pointer (`at`) or at the button that opened it
 * (`anchor`), so no scrolling list, sidebar or panel with overflow clipping or a mask can cut it
 * off or stop its blur. Hidden for the first frame while it is measured.
 */
export function FloatingMenu({
  at,
  anchor,
  children,
  wrapRef,
}: {
  readonly children: ReactNode;
  readonly wrapRef?: RefObject<HTMLDivElement | null>;
} & (
  | { readonly at: { readonly x: number; readonly y: number }; readonly anchor?: undefined }
  | { readonly anchor: RefObject<HTMLElement | null>; readonly at?: undefined }
)) {
  const local = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const node = local.current;
    if (!node) return;
    const place = () => {
      const rect = node.getBoundingClientRect();
      const size = { width: rect.width, height: rect.height };
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const button = anchor?.current?.getBoundingClientRect();
      if (at) setPosition(placeMenu(at, size, viewport));
      else if (button) setPosition(placeMenuAtButton(button, size, viewport));
    };
    place();
    window.addEventListener("resize", place);
    // A scrolled list moves the button; the menu follows it.
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [at, anchor]);

  return createPortal(
    <div
      className="floating-menu"
      data-placed={position ? "true" : "false"}
      ref={(node) => {
        local.current = node;
        if (wrapRef) wrapRef.current = node;
      }}
      style={{
        left: position?.left ?? at?.x ?? 0,
        top: position?.top ?? at?.y ?? 0,
        visibility: position ? "visible" : "hidden",
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
