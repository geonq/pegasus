// Speaks whisper-worker.py's protocol without a model: echoes the byte count as text, so a unit
// test proves framing, ordering, errors and shutdown. "FAIL" audio answers an error; "CRASH" exits.
// FAKE_WHISPER_TEXT replaces the echo (an Electron spec sends real webm bytes); FAKE_WHISPER_DELAY_MS
// holds the reply so the transcribing state can be seen.
const fixedText = process.env.FAKE_WHISPER_TEXT;
const delayMs = Number(process.env.FAKE_WHISPER_DELAY_MS) || 0;
// Chunks are joined only once a whole header or recording has arrived, never per chunk.
let chunks = [];
let size = 0;
let header;
const joined = () => {
  const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
  chunks = [all];
  return all;
};
const keep = (rest) => {
  chunks = rest.length > 0 ? [rest] : [];
  size = rest.length;
};
process.stdin.on("data", (chunk) => {
  chunks.push(chunk);
  size += chunk.length;
  for (;;) {
    if (!header) {
      const pending = joined();
      const newline = pending.indexOf(10);
      if (newline < 0) return;
      header = JSON.parse(pending.subarray(0, newline).toString("utf8"));
      keep(pending.subarray(newline + 1));
    }
    if (size < header.bytes) return;
    const pending = joined();
    const audio = pending.subarray(0, header.bytes).toString("utf8");
    keep(pending.subarray(header.bytes));
    const { id, mime } = header;
    header = undefined;
    if (audio === "CRASH") process.exit(3);
    const reply =
      audio === "FAIL"
        ? { id, ok: false, error: "decoder failed" }
        : {
            id,
            ok: true,
            text: fixedText ?? `heard ${audio}`,
            language: "de",
            durationMs: 1000,
            mime,
          };
    setTimeout(() => process.stdout.write(`${JSON.stringify(reply)}\n`), delayMs);
  }
});
process.stdin.on("end", () => process.exit(0));
