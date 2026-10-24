import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import {
  embedCardJsonInPng,
  extractCardJsonFromPng,
  isPngBuffer,
} from "@/lib/character/png";

const SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) {
    c ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function ihdr(): Buffer {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(1, 0);
  data.writeUInt32BE(1, 4);
  data[8] = 8;
  data[9] = 2;
  data[10] = 0;
  data[11] = 0;
  data[12] = 0;
  return chunk("IHDR", data);
}

function textChunk(keyword: string, text: string): Buffer {
  return chunk(
    "tEXt",
    Buffer.concat([
      Buffer.from(keyword, "latin1"),
      Buffer.from([0]),
      Buffer.from(text, "latin1"),
    ])
  );
}

function ztxtChunk(keyword: string, text: string): Buffer {
  return chunk(
    "zTXt",
    Buffer.concat([
      Buffer.from(keyword, "latin1"),
      Buffer.from([0, 0]),
      deflateSync(Buffer.from(text, "latin1")),
    ])
  );
}

function itxtChunk(
  keyword: string,
  text: string,
  compressed: boolean
): Buffer {
  const body = Buffer.from(text, "utf8");
  const payload = compressed ? deflateSync(body) : body;
  return chunk(
    "iTXt",
    Buffer.concat([
      Buffer.from(keyword, "latin1"),
      Buffer.from([0]),
      Buffer.from([compressed ? 1 : 0, 0]),
      Buffer.from("en", "latin1"),
      Buffer.from([0]),
      Buffer.from("", "latin1"),
      Buffer.from([0]),
      payload,
    ])
  );
}

function buildPng(extra: Buffer[] = []): Buffer {
  return Buffer.concat([
    SIGNATURE,
    ihdr(),
    ...extra,
    chunk("IDAT", deflateSync(Buffer.from([0, 10, 20, 30]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function keywordCount(png: Buffer, keyword: string): number {
  const needle = Buffer.concat([
    Buffer.from(keyword, "latin1"),
    Buffer.from([0]),
  ]);
  let count = 0;
  let offset = png.indexOf(needle);
  while (offset >= 0) {
    count += 1;
    offset = png.indexOf(needle, offset + needle.length);
  }
  return count;
}

const CARD = JSON.stringify({
  spec: "chara_card_v2",
  spec_version: "2.0",
  data: { name: "Aria", description: "A pilot." },
});

const CARD_V2 = JSON.stringify({
  spec: "chara_card_v2",
  spec_version: "2.0",
  data: { name: "Old", description: "Old." },
});

const CARD_V3 = JSON.stringify({
  spec: "chara_card_v3",
  spec_version: "3.0",
  data: { name: "New", description: "New.", assets: [] },
});

function base64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

describe("isPngBuffer", () => {
  it("recognises the PNG signature only", () => {
    expect(isPngBuffer(buildPng())).toBe(true);
    expect(isPngBuffer(Buffer.from("not a png"))).toBe(false);
    expect(isPngBuffer(Buffer.alloc(0))).toBe(false);
  });
});

describe("embedCardJsonInPng / extractCardJsonFromPng", () => {
  it("round-trips a card through a tEXt chunk", () => {
    const embedded = embedCardJsonInPng(buildPng(), CARD);
    expect(isPngBuffer(embedded)).toBe(true);
    expect(extractCardJsonFromPng(embedded)).toBe(CARD);
  });

  it("replaces an existing chara chunk instead of appending a second one", () => {
    const first = embedCardJsonInPng(buildPng(), CARD_V2);
    const second = embedCardJsonInPng(first, CARD);

    expect(extractCardJsonFromPng(second)).toBe(CARD);
    expect(keywordCount(second, "chara")).toBe(1);
  });

  it("writes both chara and ccv3 chunks for v3 cards", () => {
    const embedded = embedCardJsonInPng(buildPng(), CARD_V3, "3.0");

    expect(extractCardJsonFromPng(embedded)).toBe(CARD_V3);
    expect(keywordCount(embedded, "chara")).toBe(1);
    expect(keywordCount(embedded, "ccv3")).toBe(1);
  });

  it("prefers ccv3 over chara when both are present", () => {
    const mixed = buildPng([
      textChunk("chara", base64(CARD_V2)),
      textChunk("ccv3", base64(CARD_V3)),
    ]);

    expect(extractCardJsonFromPng(mixed)).toBe(CARD_V3);
  });

  it("reads zTXt and iTXt (compressed and uncompressed) card chunks", () => {
    const ztxt = buildPng([ztxtChunk("chara", base64(CARD))]);
    expect(extractCardJsonFromPng(ztxt)).toBe(CARD);

    const itxt = buildPng([itxtChunk("chara", base64(CARD), false)]);
    expect(extractCardJsonFromPng(itxt)).toBe(CARD);

    const compressedItxt = buildPng([
      itxtChunk("ccv3", base64(CARD), true),
    ]);
    expect(extractCardJsonFromPng(compressedItxt)).toBe(CARD);
  });

  it("matches card chunk keywords case-insensitively", () => {
    const png = buildPng([textChunk("CHARA", base64(CARD))]);
    expect(extractCardJsonFromPng(png)).toBe(CARD);
  });

  it("preserves unrelated chunks and their bytes", () => {
    const original = buildPng([textChunk("Software", "test-suite")]);
    const embedded = embedCardJsonInPng(original, CARD);

    expect(keywordCount(embedded, "Software")).toBe(1);
    expect(embedded.toString("latin1")).toContain("test-suite");
    expect(extractCardJsonFromPng(embedded)).toBe(CARD);
  });

  it("returns null for non-PNG data and truncated PNGs", () => {
    expect(extractCardJsonFromPng(Buffer.from("not a png"))).toBe(null);
    expect(extractCardJsonFromPng(Buffer.alloc(0))).toBe(null);

    const truncated = buildPng().subarray(0, 20);
    expect(extractCardJsonFromPng(truncated)).toBe(null);
  });

  it("throws when embedding into a non-PNG buffer", () => {
    expect(() => embedCardJsonInPng(Buffer.from("nope"), CARD)).toThrow();
  });
});
