import { describe, expect, it } from "vitest";

import {
  imageDimensionsFromBase64,
  imageDimensionsFromBuffer,
} from "@/lib/agent/image-size";

function pngBase64(width: number, height: number): string {
  const buf = Buffer.alloc(24);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf.toString("base64");
}

function gifBase64(width: number, height: number): string {
  const buf = Buffer.alloc(10);
  buf.write("GIF89a", 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf.toString("base64");
}

function bmpBase64(width: number, height: number): string {
  const buf = Buffer.alloc(26);
  buf.write("BM", 0, "ascii");
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  return buf.toString("base64");
}

describe("image-size", () => {
  it("reads PNG dimensions", () => {
    expect(imageDimensionsFromBase64(pngBase64(662, 936))).toEqual({
      width: 662,
      height: 936,
    });
  });

  it("reads GIF dimensions", () => {
    expect(imageDimensionsFromBase64(gifBase64(320, 200))).toEqual({
      width: 320,
      height: 200,
    });
  });

  it("reads BMP dimensions and ignores a negative height", () => {
    expect(imageDimensionsFromBase64(bmpBase64(800, -600))).toEqual({
      width: 800,
      height: 600,
    });
  });

  it("returns null for an unrecognized payload instead of throwing", () => {
    expect(imageDimensionsFromBuffer(Buffer.from("not an image"))).toBeNull();
    expect(imageDimensionsFromBase64("!!!!")).toBeNull();
  });
});
