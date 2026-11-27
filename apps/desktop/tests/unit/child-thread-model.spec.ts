import { expect, test } from "@playwright/test";
import { childThreadModelFromParams } from "../../electron/orchestration/orchestration-runtime";

test("a child chat opens on the provider/model the runtime resolved", () => {
  expect(childThreadModelFromParams({ model: "claude-code-account-1/claude-sonnet-5-5" })).toEqual({
    provider: "claude-code-account-1",
    modelId: "claude-sonnet-5-5",
  });
  // OpenScale ids carry their own slash; only the first one splits provider from id.
  expect(
    childThreadModelFromParams({ model: "openscale/deepseek/deepseek-v4.1-flash-1017" }),
  ).toEqual({
    provider: "openscale",
    modelId: "deepseek/deepseek-v4.1-flash-1017",
  });
});

test("no model, a bare id or junk leaves the choice to the runtime", () => {
  expect(childThreadModelFromParams({ prompt: "x" })).toBeUndefined();
  expect(childThreadModelFromParams({ model: "claude-opus-5-5" })).toBeUndefined();
  expect(childThreadModelFromParams({ model: "/x" })).toBeUndefined();
  expect(childThreadModelFromParams({ model: "x/" })).toBeUndefined();
  expect(childThreadModelFromParams(null)).toBeUndefined();
});
