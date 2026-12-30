import { expect, test } from "@playwright/test";
import { providerSteps, providerStepsLabel } from "../../src/features/conversation/provider-steps";

test("provider tool steps name the row, real reasoning does not", () => {
  const steps = providerSteps("▸ grep_search: CAP\n▸ view_file: src/limits.mjs\n");
  expect(steps).toEqual(["grep_search: CAP", "view_file: src/limits.mjs"]);
  expect(providerStepsLabel(steps)).toBe("view_file: src/limits.mjs (+1 earlier)");
  expect(providerStepsLabel(providerSteps("▸ list_dir\n"))).toBe("list_dir");
  expect(providerStepsLabel(providerSteps("I should look first.\n▸ list_dir"))).toBeUndefined();
  expect(providerStepsLabel(providerSteps(""))).toBeUndefined();
});
