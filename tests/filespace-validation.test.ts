import { describe, expect, it } from "vitest";

import { toBase64, utf8Encode } from "@/lib/filespace/crypto";
import { FilespaceError } from "@/lib/filespace/errors";
import { resolveCiphertextPath } from "@/lib/filespace/storage";
import {
  assertCipherEnvelope,
  assertIterations,
  assertSafeId,
  parseKeyEnvelope,
} from "@/lib/filespace/validate";

function envelope(value: Record<string, unknown>): string {
  return toBase64(utf8Encode(JSON.stringify(value)));
}

describe("filespace server validation", () => {
  it("accepts a well-formed cipher envelope and rejects malformed ones", () => {
    const valid = envelope({
      v: 1,
      iv: toBase64(new Uint8Array(12)),
      data: toBase64(new Uint8Array([1, 2, 3, 4])),
    });
    expect(assertCipherEnvelope(valid, "test")).toBe(valid);

    expect(() => assertCipherEnvelope("not base64!", "test")).toThrow(FilespaceError);
    expect(() =>
      assertCipherEnvelope(envelope({ v: 2, iv: "AA==", data: "AA==" }), "test"),
    ).toThrow(FilespaceError);
    expect(() =>
      assertCipherEnvelope(envelope({ v: 1, iv: "AA==" }), "test"),
    ).toThrow(FilespaceError);
  });

  it("validates key envelopes and extracts their columns", () => {
    const valid = envelope({
      v: 1,
      ephemeralPublicKey: toBase64(new Uint8Array(65)),
      iv: toBase64(new Uint8Array(12)),
      data: toBase64(new Uint8Array(48)),
    });
    const parsed = parseKeyEnvelope(valid, "test");
    expect(parsed.text).toBe(valid);
    expect(parsed.ephemeralPublicKey).toBe(toBase64(new Uint8Array(65)));
    expect(parsed.iv).toBe(toBase64(new Uint8Array(12)));

    expect(() =>
      parseKeyEnvelope(envelope({ v: 1, iv: "AA==", data: "AA==" }), "test"),
    ).toThrow(FilespaceError);
  });

  it("rejects ids that could escape a storage path", () => {
    expect(assertSafeId("abcdefghij0123456789", "id")).toBe("abcdefghij0123456789");
    expect(() => assertSafeId("../etc/passwd", "id")).toThrow(FilespaceError);
    expect(() => assertSafeId("a/b", "id")).toThrow(FilespaceError);
    expect(() => assertSafeId("short", "id")).toThrow(FilespaceError);

    expect(() => resolveCiphertextPath("../../etc/passwd")).toThrow(FilespaceError);
    expect(resolveCiphertextPath("abcdefghij0123456789/abcdefghij0123456789/v.enc")).toContain(
      "abcdefghij0123456789",
    );
  });

  it("bounds the KDF iteration count", () => {
    expect(assertIterations(600_000)).toBe(600_000);
    expect(() => assertIterations(1)).toThrow(FilespaceError);
    expect(() => assertIterations(10_000_000)).toThrow(FilespaceError);
    expect(() => assertIterations(1.5)).toThrow(FilespaceError);
  });
});
