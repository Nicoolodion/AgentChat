import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestDatabase } from "./helpers/test-db";

const testDb = createTestDatabase();

// Point the Prisma adapter at the migrated temp DB before any Prisma access.
process.env.DATABASE_URL = testDb.url;

import {
  NATIVE_PROTOCOL_HEADER,
  NativeApiError,
  type NativeEvent,
} from "@native-protocol";
import {
  BUILTIN_APP_SETTINGS,
  resolveAppSettings,
  setAppSettingsForTests,
} from "@/lib/app-settings";
import { registerUser } from "@/lib/auth";
import { decryptString, decodeKeyFromBase64 } from "@/lib/crypto";
import { env } from "@/lib/env";
import { getSessionKey } from "@/lib/keys";
import { prisma } from "@/lib/prisma";
import {
  cleanupNativeTokens,
  createOpaqueToken,
  loginNativeDevice,
  logoutNativeDevice,
  refreshNativeTokens,
  resetNativeAuthThrottleForTests,
  resolveNativeAuth,
  revokeNativeDevice,
} from "@/lib/native/device-auth";
import {
  cleanupExpiredNativeEvents,
  createNativeEvent,
  listNativeEvents,
  resetNativeEventListenersForTests,
} from "@/lib/native/events";
import { requireNativeRequest } from "@/lib/native/http";

const PASSWORD = "correct-horse-battery-staple";
const INSTALL_A = "install-aaaaaaaa";
const INSTALL_B = "install-bbbbbbbb";

async function login(overrides: Partial<Parameters<typeof loginNativeDevice>[0]> = {}) {
  return loginNativeDevice({
    username: "alice",
    password: PASSWORD,
    installId: INSTALL_A,
    deviceName: "Workstation",
    platform: "linux",
    appVersion: "0.1.0",
    ...overrides,
  });
}

function authedRequest(token: string, extraHeaders: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/native/v1/bootstrap", {
    headers: {
      Authorization: `Bearer ${token}`,
      [NATIVE_PROTOCOL_HEADER]: "1",
      ...extraHeaders,
    },
  });
}

beforeAll(async () => {
  await registerUser("alice", PASSWORD);
});

beforeEach(async () => {
  setAppSettingsForTests(resolveAppSettings(null));
  resetNativeAuthThrottleForTests();
  resetNativeEventListenersForTests();
  await prisma.nativeEvent.deleteMany({});
  await prisma.nativeToken.deleteMany({});
  await prisma.nativeDevice.deleteMany({});
  await prisma.rateLimitBucket.deleteMany({});
});

afterEach(() => {
  setAppSettingsForTests(resolveAppSettings(null));
});

afterAll(async () => {
  await prisma.$disconnect().catch(() => undefined);
  testDb.cleanup();
});

describe("native login", () => {
  it("issues an access+refresh pair and persists only token hashes", async () => {
    const res = await login();
    expect(res.user.username).toBe("alice");
    expect(res.device.installId).toBe(INSTALL_A);
    expect(res.tokens.tokenType).toBe("Bearer");
    expect(res.tokens.accessToken.length).toBeGreaterThanOrEqual(32);
    expect(res.tokens.refreshToken).not.toBe(res.tokens.accessToken);

    const rows = await prisma.nativeToken.findMany();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(res.tokens.accessToken);
    expect(JSON.stringify(rows)).not.toContain(res.tokens.refreshToken);
    expect(rows[0]!.wrappedUserKeyCipher).not.toContain("userKey");
    // The wrapped key decrypts to a 32-byte AES key.
    expect(decodeKeyFromBase64(decryptString(rows[0]!.wrappedUserKeyCipher, getSessionKey()), "k").length).toBe(32);
    // No plaintext userKey in the login response.
    expect(JSON.stringify(res)).not.toContain(decryptString(rows[0]!.wrappedUserKeyCipher, getSessionKey()));
  });

  it("rejects unknown users and wrong passwords without creating a device", async () => {
    await expect(login({ username: "nobody" })).rejects.toMatchObject({ code: "unauthorized", status: 401 });
    await expect(login({ password: "wrong" })).rejects.toMatchObject({ code: "unauthorized", status: 401 });
    expect(await prisma.nativeDevice.count()).toBe(0);
  });

  it("re-uses the device row for the same installId and enforces maxDevicesPerUser", async () => {
    setAppSettingsForTests({
      ...BUILTIN_APP_SETTINGS,
      native: { ...BUILTIN_APP_SETTINGS.native, maxDevicesPerUser: 1 },
    });
    const first = await login();
    const second = await login({ deviceName: "Renamed" });
    expect(second.device.id).toBe(first.device.id);
    expect(second.device.name).toBe("Renamed");

    await expect(login({ installId: INSTALL_B })).rejects.toMatchObject({
      code: "forbidden",
      status: 403,
    });

    // Revoking frees a slot (and re-login revives a revoked installId).
    await revokeNativeDevice({ userId: first.user.id, deviceId: first.device.id });
    const third = await login({ installId: INSTALL_B, deviceName: "Second" });
    expect(third.device.id).not.toBe(first.device.id);
  });

  it("enforces native.enabled and minAppVersion", async () => {
    setAppSettingsForTests({
      ...BUILTIN_APP_SETTINGS,
      native: { ...BUILTIN_APP_SETTINGS.native, enabled: false },
    });
    await expect(login()).rejects.toMatchObject({ code: "native_disabled", status: 403 });

    setAppSettingsForTests({
      ...BUILTIN_APP_SETTINGS,
      native: { ...BUILTIN_APP_SETTINGS.native, minAppVersion: "0.5.0" },
    });
    await expect(login({ appVersion: "0.4.9" })).rejects.toMatchObject({
      code: "version_too_old",
      status: 403,
    });
    const ok = await login({ appVersion: "0.5.0" });
    expect(ok.device.appVersion).toBe("0.5.0");
  });

  it("is disabled in guest/local mode (AUTH_REQUIRED=false)", async () => {
    const original = env.AUTH_REQUIRED;
    (env as { AUTH_REQUIRED: boolean }).AUTH_REQUIRED = false;
    try {
      await expect(login()).rejects.toMatchObject({ code: "auth_disabled", status: 403 });
    } finally {
      (env as { AUTH_REQUIRED: boolean }).AUTH_REQUIRED = original;
    }
  });
});

describe("access token resolution", () => {
  it("resolves a valid bearer token to userKey + device + admin flag", async () => {
    const res = await login();
    const ctx = await resolveNativeAuth(authedRequest(res.tokens.accessToken));
    expect(ctx.auth.userId).toBe(res.user.id);
    expect(ctx.device.id).toBe(res.device.id);
    expect(ctx.isAdmin).toBe(false);
    expect(ctx.auth.userKey.length).toBe(32);
  });

  it("returns token_revoked for unknown or revoked tokens and token_expired past expiry", async () => {
    const res = await login();
    await expect(resolveNativeAuth(authedRequest("not-a-real-token"))).rejects.toMatchObject({
      code: "token_revoked",
      status: 401,
    });

    await prisma.nativeToken.updateMany({ data: { accessExpiresAt: new Date(Date.now() - 1000) } });
    await expect(resolveNativeAuth(authedRequest(res.tokens.accessToken))).rejects.toMatchObject({
      code: "token_expired",
      status: 401,
    });
  });

  it("requireNativeRequest enforces the protocol header with 426", async () => {
    const res = await login();
    const missing = await requireNativeRequest(
      new Request("http://localhost/x", { headers: { Authorization: `Bearer ${res.tokens.accessToken}` } }),
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.response.status).toBe(426);
      const body = (await missing.response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("protocol_mismatch");
    }

    const ok = await requireNativeRequest(authedRequest(res.tokens.accessToken));
    expect(ok.ok).toBe(true);
  });
});

describe("refresh rotation + reuse detection", () => {
  it("rotates the refresh token and invalidates the previous row", async () => {
    const first = await login();
    const rotated = await refreshNativeTokens(first.tokens.refreshToken);
    expect(rotated.deviceId).toBe(first.device.id);
    expect(rotated.tokens.accessToken).not.toBe(first.tokens.accessToken);
    expect(rotated.tokens.refreshToken).not.toBe(first.tokens.refreshToken);

    const rows = await prisma.nativeToken.findMany({ orderBy: { createdAt: "asc" } });
    expect(rows).toHaveLength(2);
    expect(rows[0]!.revokedAt).not.toBeNull();
    expect(rows[1]!.rotatedFromId).toBe(rows[0]!.id);
    expect(rows[1]!.revokedAt).toBeNull();

    const ctx = await resolveNativeAuth(authedRequest(rotated.tokens.accessToken));
    expect(ctx.device.id).toBe(first.device.id);
  });

  it("replaying an already-rotated refresh token revokes the whole device", async () => {
    const first = await login();
    const rotated = await refreshNativeTokens(first.tokens.refreshToken);

    await expect(refreshNativeTokens(first.tokens.refreshToken)).rejects.toMatchObject({
      code: "token_revoked",
      status: 401,
    });

    const device = await prisma.nativeDevice.findUniqueOrThrow({ where: { id: first.device.id } });
    expect(device.revokedAt).not.toBeNull();
    const active = await prisma.nativeToken.count({
      where: { deviceId: first.device.id, revokedAt: null },
    });
    expect(active).toBe(0);
    await expect(resolveNativeAuth(authedRequest(rotated.tokens.accessToken))).rejects.toMatchObject({
      code: "token_revoked",
    });

    // A durable device.revoked event was emitted for the device's inbox.
    const events = await prisma.nativeEvent.findMany({ where: { deviceId: first.device.id } });
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("device.revoked");
  });

  it("rejects unknown and expired refresh tokens", async () => {
    await expect(refreshNativeTokens(createOpaqueToken(48))).rejects.toMatchObject({
      code: "unauthorized",
      status: 401,
    });

    const first = await login();
    await prisma.nativeToken.updateMany({ data: { refreshExpiresAt: new Date(Date.now() - 1000) } });
    await expect(refreshNativeTokens(first.tokens.refreshToken)).rejects.toMatchObject({
      code: "token_expired",
      status: 401,
    });
  });
});

describe("logout, revoke, cleanup", () => {
  it("logout revokes every token of the current device and is idempotent", async () => {
    const first = await login();
    const rotated = await refreshNativeTokens(first.tokens.refreshToken);
    const ctx = await resolveNativeAuth(authedRequest(rotated.tokens.accessToken));

    await logoutNativeDevice(ctx);
    expect(
      await prisma.nativeToken.count({ where: { deviceId: first.device.id, revokedAt: null } }),
    ).toBe(0);
    await expect(resolveNativeAuth(authedRequest(rotated.tokens.accessToken))).rejects.toMatchObject({
      code: "token_revoked",
    });
    // Idempotent: second logout is a no-op.
    await logoutNativeDevice(ctx);
  });

  it("revokeNativeDevice validates ownership and emits one event", async () => {
    const first = await login();
    expect(
      await revokeNativeDevice({ userId: "someone-else", deviceId: first.device.id }),
    ).toBe(false);
    expect(
      await revokeNativeDevice({ userId: first.user.id, deviceId: first.device.id, reason: "lost" }),
    ).toBe(true);
    expect(
      await revokeNativeDevice({ userId: first.user.id, deviceId: first.device.id, reason: "again" }),
    ).toBe(true);
    expect(await prisma.nativeEvent.count({ where: { deviceId: first.device.id } })).toBe(1);
    await expect(resolveNativeAuth(authedRequest(first.tokens.accessToken))).rejects.toMatchObject({
      code: "token_revoked",
    });
  });

  it("cleanupNativeTokens deletes only fully-expired rows", async () => {
    await login();
    await prisma.nativeToken.updateMany({ data: { refreshExpiresAt: new Date(Date.now() - 1000) } });
    expect(await cleanupNativeTokens()).toBe(1);
    expect(await prisma.nativeToken.count()).toBe(0);
  });
});

describe("durable event inbox", () => {
  it("stores payloads encrypted and replays after a cursor", async () => {
    const first = await login();
    const ctx = await resolveNativeAuth(authedRequest(first.tokens.accessToken));
    const created = await createNativeEvent({
      userId: first.user.id,
      deviceId: first.device.id,
      type: "cloud_task.completed",
      payload: { taskId: "t1", secretMarker: "do-not-leak" },
      userKey: ctx.auth.userKey,
    });
    const row = await prisma.nativeEvent.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.payloadCipher).not.toContain("do-not-leak");
    expect(row.payloadCipher).not.toContain("cloud_task.completed");

    const events = await listNativeEvents({
      deviceId: first.device.id,
      userKey: ctx.auth.userKey,
      after: 0,
    });
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("cloud_task.completed");
    expect((events[0]!.payload as unknown as { secretMarker: string }).secretMarker).toBe("do-not-leak");

    const after = await listNativeEvents({
      deviceId: first.device.id,
      userKey: ctx.auth.userKey,
      after: created.id,
    });
    expect(after).toEqual([]);
    expect(events[0]!.id satisfies NativeEvent["id"]).toBe(created.id);
  });

  it("drops expired rows on cleanup and hides them from the list", async () => {
    const first = await login();
    const ctx = await resolveNativeAuth(authedRequest(first.tokens.accessToken));
    await createNativeEvent({
      userId: first.user.id,
      deviceId: first.device.id,
      type: "system.notice",
      payload: { level: "info", message: "hello" },
      userKey: ctx.auth.userKey,
      ttlDays: -1,
    });
    expect(
      await listNativeEvents({ deviceId: first.device.id, userKey: ctx.auth.userKey, after: 0 }),
    ).toEqual([]);
    expect(await cleanupExpiredNativeEvents()).toBe(1);
  });

  it("a corrupt payload row is skipped rather than breaking the stream", async () => {
    const first = await login();
    const ctx = await resolveNativeAuth(authedRequest(first.tokens.accessToken));
    await prisma.nativeEvent.create({
      data: {
        userId: first.user.id,
        deviceId: first.device.id,
        type: "system.notice",
        payloadCipher: "not-valid-ciphertext",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const ok = await createNativeEvent({
      userId: first.user.id,
      deviceId: first.device.id,
      type: "system.notice",
      payload: { level: "info", message: "still here" },
      userKey: ctx.auth.userKey,
    });
    const events = await listNativeEvents({
      deviceId: first.device.id,
      userKey: ctx.auth.userKey,
      after: 0,
    });
    expect(events).toHaveLength(1);
    expect(events[0]!.id).toBe(ok.id);
  });
});

describe("NativeApiError envelope", () => {
  it("serializes details and retryAfterSeconds", () => {
    const err = new NativeApiError("rate_limited", "slow down", 429, {
      details: { scope: "device" },
      retryAfterSeconds: 12,
    });
    expect(err.toEnvelope()).toEqual({
      error: {
        code: "rate_limited",
        message: "slow down",
        details: { scope: "device" },
        retryAfterSeconds: 12,
      },
    });
  });
});
