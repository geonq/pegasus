import { expect, test } from "@playwright/test";
import { placeDropdown } from "../../src/ui/anchored-dropdown";

const viewport = { width: 1000, height: 700 };
const button = (top: number, left = 100) => ({
  left,
  right: left + 80,
  top,
  bottom: top + 32,
});

test("opens on the preferred side when it fits", () => {
  const placed = placeDropdown(button(600), { width: 280, height: 200 }, viewport, "above");
  expect(placed).toEqual({ side: "above", offset: 106, left: 100, maxHeight: 586 });
});

test("a below menu near the window bottom flips above instead of being cut off", () => {
  // The New thread composer's effort menu: its button sits low once the prompt has grown.
  const placed = placeDropdown(button(560), { width: 280, height: 260 }, viewport, "below");
  expect(placed.side).toBe("above");
  expect(placed.offset).toBe(700 - 560 + 6);
});

test("an above menu near the window top flips below", () => {
  const placed = placeDropdown(button(40), { width: 280, height: 200 }, viewport, "above");
  expect(placed.side).toBe("below");
  expect(placed.offset).toBe(78);
});

test("too tall for either side: the roomier side, capped so its list scrolls", () => {
  const placed = placeDropdown(button(300), { width: 280, height: 900 }, viewport, "below");
  expect(placed.side).toBe("below");
  expect(placed.maxHeight).toBe(700 - 8 - 332 - 6);
});

test("stays inside the window horizontally", () => {
  expect(placeDropdown(button(300, 900), { width: 280, height: 100 }, viewport, "below").left).toBe(
    1000 - 280 - 8,
  );
  expect(
    placeDropdown(button(300, 0), { width: 280, height: 100 }, viewport, "below", "end").left,
  ).toBe(8);
});
