import { basename } from "node:path";
import { expect, test } from "@playwright/test";
import {
  chooseThreadGrouping,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";

test("selects an empty folder from its row menu without folding it", async () => {
  test.setTimeout(120_000);
  const alphaPath = await makeWorkspace("select-alpha");
  const betaPath = await makeWorkspace("select-beta");
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [alphaPath, betaPath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    const alpha = await waitForWorkspaceByPath(window, alphaPath);
    const beta = await waitForWorkspaceByPath(window, betaPath);
    await chooseThreadGrouping(window, "workspace");
    await expect
      .poll(async () => (await getDesktopState(window)).selectedWorkspaceId)
      .not.toBe(beta.id);
    expect(alpha.id).not.toBe(beta.id);

    const group = window.locator(`.workspace-group[data-workspace-id=${JSON.stringify(beta.id)}]`);
    const folderRow = group.locator(".workspace-row__select");
    await expect(folderRow).toHaveAttribute("aria-expanded", "true");

    await group.locator(".workspace-row__menu-button").click();
    await window.getByRole("menuitem", { name: "Select folder" }).click();

    await expect
      .poll(async () => (await getDesktopState(window)).selectedWorkspaceId)
      .toBe(beta.id);
    await expect(window.locator(".topbar__workspace")).toContainText(basename(betaPath));
    await expect(folderRow).toHaveAttribute("aria-expanded", "true");
    expect((await getDesktopState(window)).collapsedWorkspaceIds).toEqual([]);
  } finally {
    await harness.close();
  }
});
