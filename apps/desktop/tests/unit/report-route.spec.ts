import { expect, test } from "@playwright/test";
import {
  recordChildSender,
  reportRecipient,
  skipNextChildReport,
  takeSkippedReport,
} from "../../electron/orchestration/report-route";

const child = { childSessionId: "kid", parentWorkspaceId: "w", parentSessionId: "creator" };
const all = () => true;

test("a child's report goes to the chat that last messaged it, else to its creator", () => {
  expect(reportRecipient(child, all)).toEqual({ workspaceId: "w", sessionId: "creator" });
  recordChildSender("kid", { workspaceId: "w", sessionId: "resumer" });
  expect(reportRecipient(child, all)).toEqual({ workspaceId: "w", sessionId: "resumer" });
  // A deleted sender chat falls back to the creator instead of dropping the report.
  expect(reportRecipient(child, (ref) => ref.sessionId !== "resumer")).toEqual({
    workspaceId: "w",
    sessionId: "creator",
  });
  // Another child keeps its own creator.
  expect(reportRecipient({ ...child, childSessionId: "other" }, all).sessionId).toBe("creator");
});

test("a skipped report is consumed once", () => {
  skipNextChildReport("kid");
  expect(takeSkippedReport("kid")).toBe(true);
  expect(takeSkippedReport("kid")).toBe(false);
});
