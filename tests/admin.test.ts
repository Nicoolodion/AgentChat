import { describe, expect, it } from "vitest";

import {
  ADMIN_UNLOCK_TTL_MS,
  createAdminUnlockToken,
  verifyAdminUnlockToken,
  verifyAdminPassword,
} from "@/lib/admin";

describe("admin unlock tokens", () => {
  it("round-trips a valid token for the same user", () => {
    const token = createAdminUnlockToken("user-1");
    expect(verifyAdminUnlockToken(token, "user-1")).toBe(true);
  });

  it("rejects a token issued for a different user", () => {
    const token = createAdminUnlockToken("user-1");
    expect(verifyAdminUnlockToken(token, "user-2")).toBe(false);
  });

  it("rejects expired tokens", () => {
    const now = Date.now();
    const token = createAdminUnlockToken("user-1", now - ADMIN_UNLOCK_TTL_MS - 1);
    expect(verifyAdminUnlockToken(token, "user-1", now)).toBe(false);
  });

  it("still accepts a token just inside its TTL", () => {
    const now = Date.now();
    const token = createAdminUnlockToken("user-1", now - ADMIN_UNLOCK_TTL_MS + 1000);
    expect(verifyAdminUnlockToken(token, "user-1", now)).toBe(true);
  });

  it("rejects tampered payloads and signatures", () => {
    const token = createAdminUnlockToken("user-1");
    const [version, encodedUser, expires, signature] = token.split(".");
    const forgedUser = Buffer.from("user-2", "utf8").toString("base64url");

    expect(
      verifyAdminUnlockToken(`${version}.${forgedUser}.${expires}.${signature}`, "user-2"),
    ).toBe(false);
    expect(
      verifyAdminUnlockToken(
        `${version}.${encodedUser}.${Number(expires) + 60_000}.${signature}`,
        "user-1",
      ),
    ).toBe(false);
    expect(verifyAdminUnlockToken(`${token.slice(0, -1)}x`, "user-1")).toBe(false);
  });

  it("rejects empty and malformed tokens", () => {
    expect(verifyAdminUnlockToken(null, "user-1")).toBe(false);
    expect(verifyAdminUnlockToken("", "user-1")).toBe(false);
    expect(verifyAdminUnlockToken("not-a-token", "user-1")).toBe(false);
    expect(verifyAdminUnlockToken("v2.a.b.c", "user-1")).toBe(false);
  });
});

describe("verifyAdminPassword", () => {
  it("returns false when no admin hash is configured", async () => {
    // The test env does not set ADMIN_PASSWORD_HASH; the guard must fail closed.
    expect(await verifyAdminPassword("anything")).toBe(false);
  });
});
