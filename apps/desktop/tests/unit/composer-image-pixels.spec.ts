import { expect, test } from "@playwright/test";
import {
  COMPOSER_IMAGE_MAX_DIMENSION,
  composerImagePixelsLimitMessage,
} from "../../contracts/composer-attachments";
import type { ComposerAttachment } from "../../contracts/desktop-state";
import {
  assertComposerAttachmentPixels,
  composerImageDimensions,
  quarantinePersistedComposerAttachments,
} from "../../electron/ipc/composer-attachment-pixels";

function attachment(data: Buffer, id = "image"): ComposerAttachment {
  return {
    id,
    kind: "image",
    name: `${id}.png`,
    mimeType: "image/png",
    data: data.toString("base64"),
  };
}

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "ascii");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function jpeg(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(21);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xc0;
  bytes.writeUInt16BE(17, 4);
  bytes[6] = 8;
  bytes.writeUInt16BE(height, 7);
  bytes.writeUInt16BE(width, 9);
  return bytes;
}

function gif(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(10);
  bytes.write("GIF89a", 0, "ascii");
  bytes.writeUInt16LE(width, 6);
  bytes.writeUInt16LE(height, 8);
  return bytes;
}

function webp(chunkType: string, data: Buffer): Buffer {
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(4 + 8 + data.length + (data.length & 1), 4);
  header.write("WEBP", 8, "ascii");
  const chunk = Buffer.alloc(8 + data.length + (data.length & 1));
  chunk.write(chunkType, 0, "ascii");
  chunk.writeUInt32LE(data.length, 4);
  data.copy(chunk, 8);
  return Buffer.concat([header, chunk]);
}

function webpExtended(width: number, height: number): Buffer {
  const data = Buffer.alloc(10);
  data[0] = 0x10;
  data[4] = (width - 1) & 0xff;
  data[5] = ((width - 1) >> 8) & 0xff;
  data[6] = ((width - 1) >> 16) & 0xff;
  data[7] = (height - 1) & 0xff;
  data[8] = ((height - 1) >> 8) & 0xff;
  data[9] = ((height - 1) >> 16) & 0xff;
  return webp("VP8X", data);
}

function webpLossy(width: number, height: number): Buffer {
  const data = Buffer.alloc(10);
  data[0] = 0x10;
  data[1] = 0x00;
  data[2] = 0x00;
  data[3] = 0x9d;
  data[4] = 0x01;
  data[5] = 0x2a;
  data.writeUInt16LE(width, 6);
  data.writeUInt16LE(height, 8);
  return webp("VP8 ", data);
}

function webpLossless(width: number, height: number): Buffer {
  const data = Buffer.alloc(5);
  data[0] = 0x2f;
  data.writeUInt32LE((width - 1) | ((height - 1) << 14), 1);
  return webp("VP8L", data);
}

test("reads dimensions for each supported composer image format", () => {
  expect(composerImageDimensions(png(640, 480))).toEqual({ width: 640, height: 480 });
  expect(composerImageDimensions(jpeg(640, 480))).toEqual({ width: 640, height: 480 });
  expect(composerImageDimensions(gif(640, 480))).toEqual({ width: 640, height: 480 });
  expect(composerImageDimensions(webpExtended(640, 480))).toEqual({
    width: 640,
    height: 480,
  });
  expect(composerImageDimensions(webpLossy(640, 480))).toEqual({ width: 640, height: 480 });
  expect(composerImageDimensions(webpLossless(640, 480))).toEqual({
    width: 640,
    height: 480,
  });
});

test("rejects each supported format over the pixel limit", () => {
  const over = COMPOSER_IMAGE_MAX_DIMENSION + 1;
  for (const data of [
    png(over, 1),
    jpeg(1, over),
    gif(over, 1),
    webpExtended(1, over),
    webpLossy(over, 1),
    webpLossless(1, over),
  ]) {
    expect(() => assertComposerAttachmentPixels([attachment(data)])).toThrow(
      composerImagePixelsLimitMessage(),
    );
  }
  expect(() =>
    assertComposerAttachmentPixels([
      attachment(png(COMPOSER_IMAGE_MAX_DIMENSION, COMPOSER_IMAGE_MAX_DIMENSION)),
    ]),
  ).not.toThrow();
});

test("unreadable or truncated images are ignored instead of rejected", () => {
  for (const bytes of [
    Buffer.alloc(0),
    Buffer.from("not an image"),
    png(9000, 9000).subarray(0, 20),
    jpeg(9000, 9000).subarray(0, 16),
    gif(9000, 9000).subarray(0, 6),
    webpExtended(9000, 9000).subarray(0, 20),
  ]) {
    expect(composerImageDimensions(bytes)).toBeUndefined();
    expect(() => assertComposerAttachmentPixels([attachment(bytes)])).not.toThrow();
  }
});

test("quarantine skips oversized saved images and keeps unreadable and valid ones", () => {
  const tiny = attachment(png(10, 10), "tiny");
  const huge = attachment(png(9000, 10), "huge");
  const unreadable = attachment(Buffer.from("broken"), "broken");
  const file: ComposerAttachment = {
    id: "notes",
    kind: "file",
    name: "notes.txt",
    mimeType: "text/plain",
    fsPath: "/tmp/notes.txt",
    sizeBytes: 12,
  };
  expect(quarantinePersistedComposerAttachments([tiny, huge, unreadable, file])).toEqual({
    kept: [tiny, unreadable, file],
    skipped: 1,
  });
});
