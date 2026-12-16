import { expect, test } from "@playwright/test";
import {
  formatThreadList,
  formatThreadReadResult,
} from "../../electron/orchestration/thread-tool-format";

const entry = (id: string, relationship: "current" | "child" | "workspace", preview = "") => ({
  threadId: id,
  workspaceId: "w",
  sessionId: id,
  title: `T ${id}`,
  status: "idle",
  relationship,
  updatedAt: "2026-12-16T00:00:00.000Z",
  preview,
});

test("list_threads lists every child but only the newest workspace threads, with short previews", () => {
  const threads = [
    entry("me", "current"),
    entry("kid", "child"),
    ...Array.from({ length: 30 }, (_, i) => entry(`ws${i}`, "workspace", "x".repeat(5000))),
  ];
  const text = formatThreadList(threads);
  expect(text).toContain("- me (current");
  expect(text).toContain("- kid (child");
  expect(text).toContain("- ws11 ");
  expect(text).not.toContain("- ws12 ");
  expect(text).toContain("(18 older workspace threads not listed;");
  expect(text.length).toBeLessThan(4000);
});

test("read_thread clips long messages and points at memory_zoom when the tail is cut", () => {
  const messages = Array.from({ length: 12 }, (_, i) => ({
    id: `m${i}`,
    role: "assistant" as const,
    text: "y".repeat(10_000),
    createdAt: "2026-12-16T00:00:00.000Z",
  }));
  const text = formatThreadReadResult({
    threadId: "t",
    sessionId: "s1",
    title: "T",
    status: "idle",
    messages,
  });
  expect(text).toContain("… (clipped)");
  expect(text).toContain("memory_zoom chat:s1");
  expect(text.length).toBeLessThan(20_000);
});
