import { inflateSync } from "node:zlib";

// Bound decompression of untrusted text chunks: a small zTXt/iTXt payload can
// otherwise inflate to many GB and exhaust the process memory.
const MAX_INFLATED_TEXT_BYTES = 4 * 1024 * 1024;

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

type PngChunk = {
  type: string;
  data: Buffer;
  /** Offset of the chunk length field. */
  start: number;
  /** Offset just past the chunk CRC. */
  end: number;
  crcOk: boolean;
};

export function isPngBuffer(buf: Buffer): boolean {
  if (!Buffer.isBuffer(buf) || buf.length < PNG_SIGNATURE.length) return false;
  return buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

function readChunks(buf: Buffer): PngChunk[] | null {
  if (!isPngBuffer(buf)) return null;

  const chunks: PngChunk[] = [];
  let offset = PNG_SIGNATURE.length;

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;

    // Malformed / truncated chunk: stop. Everything parsed so far is still
    // usable, but no partial chunk is trusted.
    if (length > 0x7fffffff || crcEnd > buf.length) break;

    const type = buf.toString("latin1", offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) break;

    const data = buf.subarray(dataStart, dataEnd);
    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf.subarray(offset + 4, dataEnd));

    chunks.push({
      type,
      data,
      start: offset,
      end: crcEnd,
      crcOk: expectedCrc === actualCrc,
    });

    offset = crcEnd;
    if (type === "IEND") break;
  }

  return chunks;
}

type KeywordField = { keyword: string; restIndex: number };

function readKeyword(data: Buffer): KeywordField | null {
  if (data.length === 0) return null;
  const index = data.indexOf(0);
  if (index <= 0) return null;
  return {
    keyword: data.toString("latin1", 0, index),
    restIndex: index + 1,
  };
}

type TextChunkValue = { keyword: string; text: string };

function decodeTextChunk(chunk: PngChunk): TextChunkValue | null {
  const { type, data } = chunk;

  if (type === "tEXt") {
    const field = readKeyword(data);
    if (!field) return null;
    return {
      keyword: field.keyword,
      text: data.toString("latin1", field.restIndex),
    };
  }

  if (type === "zTXt") {
    const field = readKeyword(data);
    if (!field) return null;
    if (field.restIndex >= data.length) return null;
    const method = data[field.restIndex];
    if (method !== 0) return null;
    try {
      const inflated = inflateSync(data.subarray(field.restIndex + 1), {
        maxOutputLength: MAX_INFLATED_TEXT_BYTES,
      });
      return { keyword: field.keyword, text: inflated.toString("latin1") };
    } catch {
      return null;
    }
  }

  if (type === "iTXt") {
    const field = readKeyword(data);
    if (!field) return null;

    let cursor = field.restIndex;
    if (cursor + 2 > data.length) return null;
    const compressionFlag = data[cursor];
    const compressionMethod = data[cursor + 1];
    cursor += 2;

    const languageEnd = data.indexOf(0, cursor);
    if (languageEnd < 0) return null;
    cursor = languageEnd + 1;

    const translatedEnd = data.indexOf(0, cursor);
    if (translatedEnd < 0) return null;
    cursor = translatedEnd + 1;

    let textData = data.subarray(cursor);
    if (compressionFlag === 1) {
      if (compressionMethod !== 0) return null;
      try {
        textData = inflateSync(textData, { maxOutputLength: MAX_INFLATED_TEXT_BYTES });
      } catch {
        return null;
      }
    }

    return { keyword: field.keyword, text: textData.toString("utf8") };
  }

  return null;
}

function decodeBase64Json(text: string): string | null {
  const compact = text.replace(/\s+/g, "");
  if (!compact) return null;

  let decoded: string;
  try {
    decoded = Buffer.from(compact, "base64").toString("utf8").trim();
  } catch {
    return null;
  }
  if (!decoded) return null;

  try {
    const parsed = JSON.parse(decoded) as unknown;
    if (parsed === null || typeof parsed !== "object") return null;
  } catch {
    return null;
  }
  return decoded;
}

function chunkKeyword(chunk: PngChunk): string | null {
  if (chunk.type !== "tEXt" && chunk.type !== "zTXt" && chunk.type !== "iTXt") {
    return null;
  }
  const field = readKeyword(chunk.data);
  return field ? field.keyword : null;
}

export function extractCardJsonFromPng(buf: Buffer): string | null {
  const chunks = readChunks(buf);
  if (!chunks) return null;

  let chara: string | null = null;
  let ccv3: string | null = null;

  for (const chunk of chunks) {
    if (!chunk.crcOk) continue;
    const keyword = chunkKeyword(chunk);
    if (!keyword) continue;
    const normalized = keyword.toLowerCase();
    if (normalized !== "chara" && normalized !== "ccv3") continue;

    const value = decodeTextChunk(chunk);
    if (!value) continue;
    const decoded = decodeBase64Json(value.text);
    if (!decoded) continue;

    if (normalized === "ccv3") {
      if (ccv3 === null) ccv3 = decoded;
    } else if (chara === null) {
      chara = decoded;
    }
  }

  // Chara Card v3 writers embed both; the v3 chunk is the authoritative one.
  return ccv3 ?? chara;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const typeBuffer = Buffer.from(type, "latin1");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function makeTextChunk(keyword: string, text: string): Buffer {
  const data = Buffer.concat([
    Buffer.from(keyword, "latin1"),
    Buffer.from([0]),
    Buffer.from(text, "latin1"),
  ]);
  return makeChunk("tEXt", data);
}

export function embedCardJsonInPng(
  png: Buffer,
  cardJsonText: string,
  specVersion?: string
): Buffer {
  const chunks = readChunks(png);
  if (!chunks || chunks.length === 0) {
    throw new Error("Invalid PNG: missing signature or chunks.");
  }
  if (chunks[0].type !== "IHDR") {
    throw new Error("Invalid PNG: first chunk is not IHDR.");
  }

  const base64 = Buffer.from(cardJsonText, "utf8").toString("base64");
  const isV3 = typeof specVersion === "string" && specVersion.trim().startsWith("3");

  const cardChunks: Buffer[] = [makeTextChunk("chara", base64)];
  if (isV3) cardChunks.push(makeTextChunk("ccv3", base64));

  const parts: Buffer[] = [PNG_SIGNATURE];
  let inserted = false;

  for (const chunk of chunks) {
    const keyword = chunkKeyword(chunk);
    if (
      keyword &&
      (keyword.toLowerCase() === "chara" || keyword.toLowerCase() === "ccv3")
    ) {
      continue;
    }

    // Preserve every non-card chunk byte-for-byte, including its original CRC.
    parts.push(png.subarray(chunk.start, chunk.end));

    if (chunk.type === "IHDR" && !inserted) {
      parts.push(...cardChunks);
      inserted = true;
    }
  }

  return Buffer.concat(parts);
}
