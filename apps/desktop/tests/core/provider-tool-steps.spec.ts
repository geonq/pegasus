import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  getDesktopState,
  getSelectedTranscript,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
  waitForWorkspaceByPath,
  writeProjectExtension,
} from "../helpers/electron-app";

const PROVIDER_ID = "tool-steps-test";
const MODEL_ID = "scripted";
const EXPECTED = [
  "text:I will look for the setting.",
  "step:▸ grep_search: PI_RETRY_CAP",
  "text:Found it, now reading the file.",
  "step:▸ view_file: src/limits.mjs\n▸ view_file: src/defaults.mjs",
  "text:The default is 7.",
];

const extensionSource = (gatePath: string) => String.raw`
import { existsSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const GATE = ${JSON.stringify(gatePath)};

const STEPS = [
  ["text", "I will look for the setting."],
  ["thinking", "▸ grep_search: PI_RETRY_CAP\n", "grep_search"],
  ["text", "Found it, now reading the file."],
  ["thinking", "▸ view_file: src/limits.mjs\n", "view_file"],
  ["text", "\n"],
  ["thinking", "▸ view_file: src/defaults.mjs\n", "view_file"],
  ["text", "The default is 7."],
];

export default function toolStepsExtension(pi) {
  pi.registerProvider("tool-steps-test", {
    baseUrl: "http://127.0.0.1:9/never-contact",
    apiKey: "LOCAL_TEST_CANARY",
    api: "tool-steps-test",
    models: [{
      id: "scripted",
      name: "Scripted tool steps",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 4096,
    }],
    streamSimple(model) {
      const output = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: output });
      let index = 0;
      const tick = () => {
        if (index === 2 && !existsSync(GATE)) {
          setTimeout(tick, 50);
          return;
        }
        if (index === STEPS.length) {
          stream.push({ type: "done", reason: "stop", message: output });
          return;
        }
        const [kind, delta, toolActivity] = STEPS[index];
        const contentIndex = index++;
        output.content.push({ type: kind, [kind]: delta });
        stream.push({ type: kind + "_start", contentIndex, partial: output });
        stream.push({
          type: kind + "_delta", contentIndex, delta, partial: output,
          ...(toolActivity ? { toolActivity } : {}),
        });
        stream.push({ type: kind + "_end", contentIndex, content: delta, partial: output });
        setTimeout(tick, 50);
      };
      setTimeout(tick, 50);
      return stream;
    },
  });
}
`;

async function transcriptOrder(window: Page): Promise<string[]> {
  const transcript = (await getSelectedTranscript(window))?.transcript ?? [];
  return transcript.flatMap((item) =>
    item.kind === "thinking"
      ? [`step:${item.text.trim().replace(/\n+/g, "\n")}`]
      : item.kind === "message" && item.role === "assistant"
        ? [`text:${item.text.trim()}`]
        : [],
  );
}

async function expectSteps(window: Page, screenshot: string): Promise<void> {
  await expect.poll(() => transcriptOrder(window)).toEqual(EXPECTED);
  await expect(window.getByText("The default is 7.", { exact: true })).toBeVisible();
  await expect(window.getByTestId("timeline-thinking")).toHaveText([
    "grep_search: PI_RETRY_CAP",
    "view_file: src/defaults.mjs (+1 earlier)",
  ]);
  await window.screenshot({ path: screenshot });
}

test("a provider's own tool steps stay between its texts, live and after relaunch", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspacePath = await makeWorkspace("provider-tool-steps");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: PROVIDER_ID,
      defaultModel: MODEL_ID,
      enabledModels: [`${PROVIDER_ID}/${MODEL_ID}`],
      packages: [],
      cacheWarming: "off",
      compaction: { enabled: false },
    }),
  );
  const gatePath = join(userDataDir, "continue-reply");
  await writeProjectExtension(workspacePath, "tool-steps.ts", extensionSource(gatePath));

  let threadTitle = "";
  const firstRun = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    scrubProviderEnv: true,
  });
  try {
    const window = await firstRun.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await window
      .getByRole("complementary")
      .getByRole("button", { name: "New chat", exact: true })
      .click();
    await window.getByLabel("New thread prompt", { exact: true }).fill("Find the retry cap.");
    await window.getByRole("button", { name: "Start thread", exact: true }).click();
    await expect.poll(() => transcriptOrder(window)).toEqual(EXPECTED.slice(0, 2));
    await window.screenshot({ path: test.info().outputPath("streaming.png") });
    await writeFile(gatePath, "");
    await expectSteps(window, test.info().outputPath("live.png"));
    threadTitle = (await window.locator(".chat-header__title").innerText()).trim();
  } finally {
    await firstRun.close();
  }

  const secondRun = await launchDesktop(userDataDir, { agentDir, scrubProviderEnv: true });
  try {
    const window = await secondRun.firstWindow();
    await selectSession(window, threadTitle);
    await expectSteps(window, test.info().outputPath("reopened.png"));
    const before = (await getDesktopState(window)).selectedSessionId;
    const answer = window.locator(".timeline-item--assistant", { hasText: "The default is 7." });
    await answer.hover();
    await answer.getByTestId("fork-from-message").click();
    await window.getByTestId("fork-modal-confirm").click();
    await expect(window.getByTestId("fork-modal")).toHaveCount(0);
    await expect
      .poll(async () => (await getDesktopState(window)).selectedSessionId)
      .not.toBe(before);
    await expectSteps(window, test.info().outputPath("forked.png"));
  } finally {
    await secondRun.close();
  }
});
