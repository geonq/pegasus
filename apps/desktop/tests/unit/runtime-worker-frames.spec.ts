import { expect, test } from "@playwright/test";
import { FrameReader } from "../../electron/runtime-worker-frames";

const frame = (body: string) => {
  const bytes = Buffer.from(body);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length, 0);
  return Buffer.concat([header, bytes]);
};

test("reassembles frames split at any byte and several per chunk", () => {
  const stream = Buffer.concat([frame('{"type":"hello"}'), frame(""), frame("x".repeat(70_000))]);
  for (const size of [1, 3, 4, 5, 1000, stream.length]) {
    const reader = new FrameReader(1 << 20);
    const out: string[] = [];
    for (let i = 0; i < stream.length; i += size)
      for (const body of reader.push(stream.subarray(i, i + size))) out.push(body.toString());
    expect(out).toEqual(['{"type":"hello"}', "", "x".repeat(70_000)]);
  }
});

test("a frame returned earlier is not overwritten by later chunks", () => {
  const reader = new FrameReader(1 << 20);
  const [first] = reader.push(frame("first"));
  reader.push(frame("second"));
  expect(first!.toString()).toBe("first");
});

test("rejects a frame over the limit", () => {
  expect(() => new FrameReader(8).push(frame("123456789"))).toThrow(/frame too large: 9/);
});

test("an 8 MB frame in 4 KB chunks stays linear", () => {
  const big = frame("y".repeat(8 * 1024 * 1024));
  const reader = new FrameReader(32 * 1024 * 1024);
  const started = performance.now();
  let got = 0;
  for (let i = 0; i < big.length; i += 4096) got += reader.push(big.subarray(i, i + 4096)).length;
  expect(got).toBe(1);
  // The old Buffer.concat loop copied ~8 GB here; linear reassembly takes milliseconds.
  expect(performance.now() - started).toBeLessThan(2000);
});
