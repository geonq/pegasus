import {
  assertComposerImagePixels,
  composerImagePixelsLimitError,
  quarantineComposerAttachments,
} from "../../contracts/composer-attachments";
import type { ComposerAttachment } from "../../contracts/desktop-state";

interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

function pngDimensions(bytes: Buffer): ImageDimensions | undefined {
  if (
    bytes.length < 24 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a ||
    bytes.toString("ascii", 12, 16) !== "IHDR"
  ) {
    return undefined;
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

function jpegDimensions(bytes: Buffer): ImageDimensions | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return undefined;
  }
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) return undefined;
    const marker = bytes[offset]!;
    offset += 1;
    if (
      marker === 0x00 ||
      marker === 0x01 ||
      marker === 0xd8 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return undefined;
    if (offset + 2 > bytes.length) return undefined;
    const segmentLength = bytes.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return undefined;
    const isFrameHeader =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrameHeader) {
      if (segmentLength < 7) return undefined;
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    offset += segmentLength;
  }
  return undefined;
}

function gifDimensions(bytes: Buffer): ImageDimensions | undefined {
  if (bytes.length < 10) return undefined;
  const signature = bytes.toString("ascii", 0, 6);
  if (signature !== "GIF87a" && signature !== "GIF89a") return undefined;
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

function readUInt24LE(bytes: Buffer, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
}

function webpDimensions(bytes: Buffer): ImageDimensions | undefined {
  if (
    bytes.length < 16 ||
    bytes.toString("ascii", 0, 4) !== "RIFF" ||
    bytes.toString("ascii", 8, 12) !== "WEBP"
  ) {
    return undefined;
  }
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkType = bytes.toString("ascii", offset, offset + 4);
    const chunkSize = bytes.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkSize;
    if (dataEnd > bytes.length) return undefined;
    if (chunkType === "VP8X") {
      if (chunkSize < 10) return undefined;
      const width = readUInt24LE(bytes, dataStart + 4) + 1;
      const height = readUInt24LE(bytes, dataStart + 7) + 1;
      return { width, height };
    }
    if (chunkType === "VP8 ") {
      if (
        chunkSize < 10 ||
        bytes[dataStart + 3] !== 0x9d ||
        bytes[dataStart + 4] !== 0x01 ||
        bytes[dataStart + 5] !== 0x2a
      ) {
        return undefined;
      }
      const width = bytes.readUInt16LE(dataStart + 6) & 0x3fff;
      const height = bytes.readUInt16LE(dataStart + 8) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (chunkType === "VP8L") {
      if (chunkSize < 5 || bytes[dataStart] !== 0x2f) return undefined;
      const bits = bytes.readUInt32LE(dataStart + 1);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
      };
    }
    offset = dataEnd + (chunkSize & 1);
  }
  return undefined;
}

export function composerImageDimensions(bytes: Buffer): ImageDimensions | undefined {
  return (
    pngDimensions(bytes) ?? jpegDimensions(bytes) ?? gifDimensions(bytes) ?? webpDimensions(bytes)
  );
}

function attachmentImageSize(attachment: ComposerAttachment): ImageDimensions | undefined {
  if (attachment.kind !== "image") {
    return undefined;
  }
  return composerImageDimensions(Buffer.from(attachment.data, "base64"));
}

export function assertComposerAttachmentPixels(attachments: readonly ComposerAttachment[]): void {
  for (const attachment of attachments) {
    const size = attachmentImageSize(attachment);
    if (!size) {
      continue;
    }
    assertComposerImagePixels(size.width, size.height);
  }
}

export function quarantinePersistedComposerAttachments(
  attachments: readonly ComposerAttachment[],
): {
  readonly kept: ComposerAttachment[];
  readonly skipped: number;
} {
  const { kept: byteKept, skipped: byteSkipped } = quarantineComposerAttachments(attachments);
  const kept: ComposerAttachment[] = [];
  let skipped = byteSkipped;
  for (const attachment of byteKept) {
    const size = attachmentImageSize(attachment);
    if (size && composerImagePixelsLimitError(size.width, size.height)) {
      skipped += 1;
      continue;
    }
    kept.push(attachment);
  }
  return { kept, skipped };
}
