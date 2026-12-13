/**
 * Cheap, dependency-free image dimension probe for base64 image payloads.
 *
 * `image_analyze` labels every image it sends to the vision model. Including the
 * pixel dimensions stops the agent from guessing coordinates (for example,
 * `PIL.Image.getpixel((x, 1100))` on a 936 px tall page render).
 */

export type ImageDimensions = { width: number; height: number };

function readUInt24LE(buf: Buffer, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8) | (buf[offset + 2]! << 16);
}

function jpegDimensions(buf: Buffer): ImageDimensions | null {
  let offset = 2; // skip SOI
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let marker = buf[offset + 1]!;
    // Skip padding 0xFF bytes.
    while (marker === 0xff) {
      offset += 1;
      marker = buf[offset + 1]!;
    }
    // Standalone markers without a length field.
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = buf.readUInt16BE(offset + 2);
    if (length < 2) return null;
    const isSof =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 && // DHT
      marker !== 0xc8 && // JPG
      marker !== 0xcc; // DAC
    if (isSof) {
      if (offset + 9 >= buf.length) return null;
      return {
        height: buf.readUInt16BE(offset + 5),
        width: buf.readUInt16BE(offset + 7),
      };
    }
    offset += 2 + length;
  }
  return null;
}

function webpDimensions(buf: Buffer): ImageDimensions | null {
  if (buf.length < 30) return null;
  const chunk = buf.toString("ascii", 12, 16);
  if (chunk === "VP8X") {
    return {
      width: readUInt24LE(buf, 24) + 1,
      height: readUInt24LE(buf, 27) + 1,
    };
  }
  if (chunk === "VP8L") {
    const bits = buf.readUInt32LE(21);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1,
    };
  }
  if (chunk === "VP8 ") {
    // Lossy VP8 starts with a 3-byte frame tag, then the 0x9d 0x01 0x2a start
    // code; width and height follow as 14-bit little-endian values.
    if (buf.length < 30 || buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) {
      return null;
    }
    return {
      width: buf.readUInt16LE(26) & 0x3fff,
      height: buf.readUInt16LE(28) & 0x3fff,
    };
  }
  return null;
}

export function imageDimensionsFromBuffer(buf: Buffer): ImageDimensions | null {
  if (buf.length < 10) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A, then an IHDR chunk.
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  }

  // GIF87a / GIF89a
  const gifHeader = buf.toString("ascii", 0, 6);
  if (gifHeader === "GIF87a" || gifHeader === "GIF89a") {
    return {
      width: buf.readUInt16LE(6),
      height: buf.readUInt16LE(8),
    };
  }

  // BMP ("BM")
  if (buf[0] === 0x42 && buf[1] === 0x4d && buf.length >= 26) {
    return {
      width: Math.abs(buf.readInt32LE(18)),
      height: Math.abs(buf.readInt32LE(22)),
    };
  }

  // JPEG (SOI + SOFn)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    return jpegDimensions(buf);
  }

  // WebP (RIFF....WEBP)
  if (
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return webpDimensions(buf);
  }

  return null;
}

export function imageDimensionsFromBase64(base64: string): ImageDimensions | null {
  try {
    return imageDimensionsFromBuffer(Buffer.from(base64, "base64"));
  } catch {
    return null;
  }
}
