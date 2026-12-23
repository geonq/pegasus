import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { writeFileAtomicQueued } from "../../electron/persistence/atomic-file-write";

test("keeps ui-state readable while a new version replaces it", async () => {
  const filePath = join(await mkdtemp(join(tmpdir(), "ui-state-replace-")), "ui-state.json");
  const validate = (value: unknown) => value;
  await writeFileAtomicQueued(filePath, '{"n":0}\n', validate);
  let missing = 0;
  let reads = 0;
  let stop = false;
  const reader = (async () => {
    while (!stop) {
      try {
        await readFile(filePath, "utf8");
        reads += 1;
        // Model independent readers yielding between reads rather than an I/O spin loop.
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      } catch (error) {
        if (!isMissingFile(error)) {
          throw error;
        }
        missing += 1;
      }
    }
  })();

  for (let n = 1; n <= 30; n += 1) {
    await writeFileAtomicQueued(filePath, `{"n":${n}}\n`, validate);
  }
  stop = true;
  await reader;

  expect(reads).toBeGreaterThan(0);
  expect(missing).toBe(0);
});

test("checks the saved file only when something else changed it, and skips an equal save", async () => {
  const filePath = join(await mkdtemp(join(tmpdir(), "ui-state-cheap-")), "ui-state.json");
  let checks = 0;
  const validate = (value: unknown) => {
    checks += 1;
    return value;
  };
  await writeFileAtomicQueued(filePath, '{"n":1}\n', validate);
  await writeFileAtomicQueued(filePath, '{"n":2}\n', validate);
  expect(checks).toBe(0);
  expect(await readFile(`${filePath}.bak`, "utf8")).toBe('{"n":1}\n');

  const before = await stat(filePath, { bigint: true });
  await writeFileAtomicQueued(filePath, '{"n":2}\n', validate);
  const after = await stat(filePath, { bigint: true });
  expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs]);

  await writeFile(filePath, '{"n":7}\n');
  await writeFileAtomicQueued(filePath, '{"n":2}\n', validate);
  expect(checks).toBe(1);
  expect(await readFile(filePath, "utf8")).toBe('{"n":2}\n');

  await writeFile(filePath, "{broken");
  await writeFileAtomicQueued(filePath, '{"n":3}\n', validate);
  expect(await readFile(`${filePath}.bak`, "utf8")).toBe('{"n":7}\n');
  expect(await readFile(filePath, "utf8")).toBe('{"n":3}\n');
});

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
