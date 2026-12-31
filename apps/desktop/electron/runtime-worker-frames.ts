/**
 * Splits a byte stream of `u32be length + body` frames. Bytes are appended into a buffer that
 * doubles when full and consumed frames are compacted once per chunk, so a multi-megabyte frame
 * costs linear time (923644b0 fixed the same quadratic `Buffer.concat` in HostClient).
 */
export function encodeFrame(message: unknown, maxFrame: number): Buffer {
  const json = JSON.stringify(message);
  if (json === undefined) throw new TypeError("frame is not serializable");
  const bodyLength = Buffer.byteLength(json);
  if (bodyLength > maxFrame) throw new RangeError(`frame too large: ${bodyLength}`);
  const body = Buffer.from(json);
  const frame = Buffer.allocUnsafe(4 + bodyLength);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

export function encodeFrameWithFallback(
  message: unknown,
  fallback: unknown,
  maxFrame: number,
): Buffer {
  try {
    return encodeFrame(message, maxFrame);
  } catch {
    return encodeFrame(fallback, maxFrame);
  }
}

export class FrameReader {
  private buffer: Buffer = Buffer.alloc(0);
  private end = 0;

  constructor(private readonly maxFrame: number) {}

  /** Returns the frames this chunk completed; throws when a frame announces more than maxFrame. */
  push(chunk: Buffer): Buffer[] {
    const needed = this.end + chunk.length;
    if (needed > this.buffer.length) {
      let capacity = Math.max(this.buffer.length * 2, 64 * 1024);
      while (capacity < needed) capacity *= 2;
      const next = Buffer.allocUnsafe(capacity);
      this.buffer.copy(next, 0, 0, this.end);
      this.buffer = next;
    }
    chunk.copy(this.buffer, this.end);
    this.end = needed;
    const frames: Buffer[] = [];
    let start = 0;
    while (this.end - start >= 4) {
      const length = this.buffer.readUInt32BE(start);
      if (length > this.maxFrame) throw new RangeError(`frame too large: ${length}`);
      if (this.end - start < 4 + length) break;
      // Copied out: the buffer is compacted and reused below.
      frames.push(Buffer.from(this.buffer.subarray(start + 4, start + 4 + length)));
      start += 4 + length;
    }
    if (start > 0) {
      this.buffer.copyWithin(0, start, this.end);
      this.end -= start;
    }
    return frames;
  }
}
