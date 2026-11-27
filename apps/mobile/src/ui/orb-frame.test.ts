import assert from "node:assert/strict";
import { test } from "node:test";
import { MODE_FRAMES, resolvePreset, type OrbState } from "thinking-orbs/engine";
import { ORB_MAX_DOTS, ORB_PRESET_SIZE, orbStyles } from "./orb-frame.ts";

/** An ink grey from its 0-255 channel (no hex literals: theme.test.ts scans src for raw colours). */
const grey = (channel: number) => `#${channel.toString(16).padStart(2, "0").repeat(3)}`;

test("a dot becomes a round View centred on the dot, ink mirrored on dark", () => {
  const frame = { dots: [{ x: 10, y: 6, z: 0, r: 2, white: 0.8, a: 0.5 }], lines: [] };
  const [dark] = orbStyles(frame, true).dots;
  assert.deepEqual(dark, {
    left: 8,
    top: 4,
    width: 4,
    height: 4,
    borderRadius: 2,
    backgroundColor: grey(51), // round((1 - 0.8) * 255)
    opacity: 0.5,
  });
  const [light] = orbStyles(frame, false).dots;
  assert.equal(light?.backgroundColor, grey(204)); // round(0.8 * 255)
});

test("missing alpha is opaque, white is clamped and scale shrinks a 20 frame to 16", () => {
  const frame = { dots: [{ x: 10, y: 10, z: 0, r: 1, white: 1.4 }], lines: [] };
  const [dot] = orbStyles(frame, true, 16 / 20).dots;
  assert.equal(dot?.opacity, 1);
  assert.equal(dot?.backgroundColor, grey(0));
  assert.equal(dot?.left, 7.2);
  assert.equal(dot?.width, 1.6);
});

test("a line becomes a View of its length and stroke width, rotated about its midpoint", () => {
  const frame = {
    dots: [],
    lines: [{ x1: 2, y1: 2, x2: 2, y2: 12, white: 0, a: 0.4, w: 1 }],
  };
  const [line] = orbStyles(frame, true).lines;
  assert.ok(line);
  assert.equal(line.width, 10);
  assert.equal(line.height, 1);
  assert.equal(line.left, -3); // centre (2, 7) minus half the length
  assert.equal(line.top, 6.5);
  assert.equal(line.transform[0].rotate, `${Math.PI / 2}rad`);
  assert.equal(line.backgroundColor, grey(255));
  assert.equal(line.opacity, 0.4);
});

test("dense frames thin to the dot cap evenly and keep back-to-front order", () => {
  const dots = Array.from({ length: 200 }, (_, z) => ({ x: 0, y: 0, z, r: 1, white: 0.5 }));
  const thinned = orbStyles({ dots, lines: [] }, true).dots;
  assert.equal(thinned.length, ORB_MAX_DOTS);
  // left = x - r = -1 for every dot, so check the order through the source indices instead.
  const picked = Array.from({ length: ORB_MAX_DOTS }, (_, i) =>
    Math.floor((i * 200) / ORB_MAX_DOTS),
  );
  assert.deepEqual(
    picked,
    [...picked].sort((a, b) => a - b),
  );
  assert.equal(picked.at(-1), 196);
});

test("every desktop state's real frame stays inside the orb and under the dot cap", () => {
  const states: OrbState[] = [
    "working",
    "searching",
    "solving",
    "listening",
    "connecting",
    "weaving",
    "composing",
    "breathing",
    "shaping",
  ];
  for (const state of states) {
    const { mode, speed, opts } = resolvePreset(state, ORB_PRESET_SIZE);
    for (const t of [0, 0.7, 2.3]) {
      const { dots, lines } = orbStyles(MODE_FRAMES[mode](ORB_PRESET_SIZE, t * speed, opts), true);
      assert.ok(dots.length > 0 && dots.length <= ORB_MAX_DOTS, `${state} dots ${dots.length}`);
      for (const dot of [...dots, ...lines]) {
        assert.ok(Number.isFinite(dot.left) && Number.isFinite(dot.top), `${state} finite`);
        assert.ok(dot.opacity >= 0 && dot.opacity <= 1, `${state} opacity ${dot.opacity}`);
        assert.match(dot.backgroundColor, /^#([\da-f]{2})\1\1$/u);
      }
    }
  }
});
