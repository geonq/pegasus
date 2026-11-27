import { expect, test } from "@playwright/test";
import { createEmptyDesktopAppState } from "../../contracts/desktop-state";
import { applyDesktopStatePatch } from "../../contracts/state-patch";
import { RemoteStatePatcher } from "../../electron/remote/remote-state-delta";

const at = (revision: number, title: string) => ({
  ...createEmptyDesktopAppState(),
  revision,
  workspaces: [
    {
      id: "w",
      name: "w",
      path: "D:/w",
      kind: "primary" as const,
      sessions: [
        {
          id: "s",
          title,
          updatedAt: "2026-11-20T10:00:00.000Z",
          preview: "",
          status: "idle" as const,
          hasUnseenUpdate: false,
        },
      ],
    },
  ],
});

test("a phone gets one whole state, then patches that rebuild each state from the last", () => {
  const patcher = new RemoteStatePatcher();
  const a = at(1, "a");
  expect(patcher.next(a, true)).toEqual({ state: a });
  const b = at(2, "b");
  const step = patcher.next(b, true);
  expect(step && "patch" in step).toBe(true);
  if (!step || !("patch" in step)) return;
  expect(applyDesktopStatePatch(a, step.patch)).toEqual(b);
  // A revision-only change sends nothing; an older state is dropped.
  expect(patcher.next({ ...b, revision: 3 }, true)).toBeNull();
  expect(patcher.next(at(1, "old"), true)).toBeNull();
  // The next patch still starts from b, the state the phone holds.
  const c = at(4, "c");
  const next = patcher.next(c, true);
  if (!next || !("patch" in next)) throw new Error("expected a patch");
  expect(next.patch.baseRevision).toBe(2);
  expect(applyDesktopStatePatch(b, next.patch)).toEqual(c);
});

test("a phone that did not ask for patches, or a new baseline, gets whole states", () => {
  const patcher = new RemoteStatePatcher();
  patcher.based(at(1, "a"));
  const b = at(2, "b");
  expect(patcher.next(b, false)).toEqual({ state: b });
  patcher.based(at(9, "pulled"));
  const step = patcher.next(at(10, "z"), true);
  if (!step || !("patch" in step)) throw new Error("expected a patch");
  expect(step.patch.baseRevision).toBe(9);
});
