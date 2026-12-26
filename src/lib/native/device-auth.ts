/**
 * Native desktop bearer device authentication.
 *
 * Token model:
 *   - Access token: opaque random 32-byte base64url, stored only as sha256 hash,
 *     short-lived (admin accessTokenTtlMinutes).
 *   - Refresh token: separate 48-byte secret, stored only as sha256 hash,
 *     rotated on every refresh. Rotation revokes the previous row and inserts
 *     a successor row (rotatedFromId), so replaying an already-rotated or
 *     revoked refresh token is detectable and revokes the whole device.
 *   - The user's AES key is wrapped on the token row under SESSION_ENCRYPTION_KEY
 *     (same envelope as cookie sessions and mobile bearer tokens), so refreshes
 *     never need the user's password and the raw userKey never leaves the server.
 */
import { randomBytes } from "node:crypto";

import type { AuthContext } from "@/lib/auth";
import { decryptString, encryptString, decodeKeyFromBase64, unwrapUserKey } from "@/lib/crypto";
import { env } from "@/lib/env";
import { getSessionKey, hashToken } from "@/lib/keys";
import { getDummyPasswordHash, verifyPasswordHash } from "@/lib/password";
import { prisma } from "@/lib/prisma";
import { reloadAppSettings, getNativeSettings } from "@/lib/app-settings";
import { isAdminUsername } from "@/lib/admin";
import {
  NATIVE_PROTOCOL_VERSION,
  type NativeDeviceInfo,
  type NativeLoginRequest,
  type NativeLoginResponse,
  type NativeTokenPair,
  type NativeUserSummary,
} from "@native-protocol";
import { NativeApiError } from "@native-protocol";

import { isAppVersionTooOld } from "./settings";
import { createNativeEvent } from "./events";

export type NativeAuthContext = {
  auth: AuthContext;
  device: {
    id: string;
    userId: string;
    installId: string;
    name: string;
    platform: string;
    appVersion: string;
    createdAt: Date;
    lastSeenAt: Date;
    revokedAt: Date | null;
  };
  tokenId: string;
  isAdmin: boolean;
};

export function createOpaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

function tokenExpiries(): {
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
} {
  const settings = getNativeSettings();
  const now = Date.now();
  return {
    accessExpiresAt: new Date(now + settings.accessTokenTtlMinutes * 60 * 1000),
    refreshExpiresAt: new Date(now + settings.refreshTokenTtlDays * 24 * 60 * 60 * 1000),
  };
}

function toDeviceInfo(device: {
  id: string;
  installId: string;
  name: string;
  platform: string;
  appVersion: string;
  createdAt: Date;
  lastSeenAt: Date;
  revokedAt: Date | null;
}): NativeDeviceInfo {
  return {
    id: device.id,
    installId: device.installId,
    name: device.name,
    platform: device.platform as NativeDeviceInfo["platform"],
    appVersion: device.appVersion,
    createdAt: device.createdAt.toISOString(),
    lastSeenAt: device.lastSeenAt.toISOString(),
    revokedAt: device.revokedAt ? device.revokedAt.toISOString() : null,
  };
}

async function issueTokenPair(input: {
  userId: string;
  deviceId: string;
  wrappedUserKeyCipher: string;
  rotatedFromId?: string | null;
}): Promise<NativeTokenPair> {
  const accessToken = createOpaqueToken(32);
  const refreshToken = createOpaqueToken(48);
  const { accessExpiresAt, refreshExpiresAt } = tokenExpiries();

  await prisma.nativeToken.create({
    data: {
      userId: input.userId,
      deviceId: input.deviceId,
      accessTokenHash: hashToken(accessToken),
      refreshTokenHash: hashToken(refreshToken),
      wrappedUserKeyCipher: input.wrappedUserKeyCipher,
      accessExpiresAt,
      refreshExpiresAt,
      rotatedFromId: input.rotatedFromId ?? null,
    },
  });

  return {
    tokenType: "Bearer",
    accessToken,
    refreshToken,
    accessExpiresAt: accessExpiresAt.toISOString(),
    refreshExpiresAt: refreshExpiresAt.toISOString(),
  };
}

export function assertNativeAvailable(): void {
  if (!env.AUTH_REQUIRED) {
    throw new NativeApiError(
      "auth_disabled",
      "The native API is unavailable in guest/local mode (AUTH_REQUIRED=false).",
      403,
    );
  }
  const settings = getNativeSettings();
  if (!settings.enabled) {
    throw new NativeApiError("native_disabled", "The desktop app integration is disabled.", 403);
  }
}

export function assertAppVersionAllowed(appVersion: string): void {
  const settings = getNativeSettings();
  if (isAppVersionTooOld(appVersion, settings.minAppVersion)) {
    throw new NativeApiError(
      "version_too_old",
      `This desktop app version (${appVersion || "unknown"}) is below the minimum supported version (${settings.minAppVersion}). Please update.`,
      403,
      { details: { minAppVersion: settings.minAppVersion } },
    );
  }
}

/**
 * Username + password login for a native device. Returns a fresh token pair and
 * a device row (created or refreshed, un-revoking an earlier revoked row for
 * the same installId because the user just re-authenticated with a password).
 */
export async function loginNativeDevice(input: NativeLoginRequest): Promise<NativeLoginResponse> {
  await reloadAppSettings();
  assertNativeAvailable();

  const settings = getNativeSettings();
  if (isAppVersionTooOld(input.appVersion, settings.minAppVersion)) {
    throw new NativeApiError(
      "version_too_old",
      `This desktop app version (${input.appVersion || "unknown"}) is below the minimum supported version (${settings.minAppVersion}). Please update.`,
      403,
      { details: { minAppVersion: settings.minAppVersion } },
    );
  }

  const normalized = input.username.trim().toLowerCase();
  const user = await prisma.user.findUnique({ where: { username: normalized } });
  if (!user) {
    await verifyPasswordHash(input.password, await getDummyPasswordHash());
    throw new NativeApiError("unauthorized", "Invalid username or password.", 401);
  }

  const ok = await verifyPasswordHash(input.password, user.passwordHash);
  if (!ok) {
    throw new NativeApiError("unauthorized", "Invalid username or password.", 401);
  }

  const { userKeyBase64, rewrappedUserKey } = await unwrapUserKey(
    user.wrappedUserKey,
    input.password,
    user.keyDerivationSalt,
  );
  if (rewrappedUserKey) {
    await prisma.user.update({
      where: { id: user.id },
      data: { wrappedUserKey: rewrappedUserKey },
    });
  }

  const existing = await prisma.nativeDevice.findUnique({
    where: { userId_installId: { userId: user.id, installId: input.installId } },
  });

  let device = existing;
  if (existing) {
    device = await prisma.nativeDevice.update({
      where: { id: existing.id },
      data: {
        name: input.deviceName.trim().slice(0, 80) || existing.name,
        platform: input.platform,
        appVersion: input.appVersion.slice(0, 40),
        lastSeenAt: new Date(),
        // A successful password login restores this install; all older tokens
        // were already revoked when the device was revoked.
        revokedAt: null,
      },
    });
  } else {
    const activeDevices = await prisma.nativeDevice.count({
      where: { userId: user.id, revokedAt: null },
    });
    if (activeDevices >= settings.maxDevicesPerUser) {
      throw new NativeApiError(
        "forbidden",
        `Device limit reached (${settings.maxDevicesPerUser}). Revoke an old device before signing in on a new one.`,
        403,
        { details: { maxDevicesPerUser: settings.maxDevicesPerUser } },
      );
    }
    device = await prisma.nativeDevice.create({
      data: {
        userId: user.id,
        installId: input.installId,
        name: input.deviceName.trim().slice(0, 80) || "Desktop device",
        platform: input.platform,
        appVersion: input.appVersion.slice(0, 40),
      },
    });
  }

  const wrappedUserKeyCipher = encryptString(userKeyBase64, getSessionKey());
  const tokens = await issueTokenPair({
    userId: user.id,
    deviceId: device.id,
    wrappedUserKeyCipher,
  });

  const userSummary: NativeUserSummary = {
    id: user.id,
    username: user.username,
    isAdmin: isAdminUsername(user.username),
  };

  return {
    user: userSummary,
    device: toDeviceInfo(device),
    tokens,
    protocolVersion: NATIVE_PROTOCOL_VERSION,
    native: {
      enabled: settings.enabled,
      minAppVersion: settings.minAppVersion,
      allowedModes: settings.allowedModes,
    },
  };
}

/**
 * Rotate a refresh token. Reuse of an already-revoked/rotated row revokes the
 * whole device and returns 401 (token_revoked).
 */
export async function refreshNativeTokens(refreshToken: string): Promise<{
  deviceId: string;
  tokens: NativeTokenPair;
}> {
  await reloadAppSettings();
  assertNativeAvailable();

  const hash = hashToken(refreshToken);
  const row = await prisma.nativeToken.findUnique({
    where: { refreshTokenHash: hash },
    include: { device: true },
  });
  if (!row) {
    throw new NativeApiError("unauthorized", "Invalid refresh token.", 401);
  }

  if (row.revokedAt || row.device.revokedAt) {
    // Replay of an already-rotated/revoked refresh token: revoke everything on
    // the device (defense against stolen token reuse).
    await revokeNativeDeviceInternal({
      userId: row.userId,
      deviceId: row.deviceId,
      reason: "refresh_token_reuse",
    }).catch(() => undefined);
    throw new NativeApiError("token_revoked", "Refresh token is no longer valid.", 401);
  }

  if (row.refreshExpiresAt.getTime() <= Date.now()) {
    await prisma.nativeToken.update({
      where: { id: row.id },
      data: { revokedAt: new Date() },
    }).catch(() => undefined);
    throw new NativeApiError("token_expired", "Refresh token expired. Please sign in again.", 401);
  }

  // Claim the rotation atomically; lose the race => treat as reuse.
  const claimed = await prisma.nativeToken.updateMany({
    where: { id: row.id, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (claimed.count === 0) {
    await revokeNativeDeviceInternal({
      userId: row.userId,
      deviceId: row.deviceId,
      reason: "refresh_token_reuse",
    });
    throw new NativeApiError("token_revoked", "Refresh token is no longer valid.", 401);
  }

  // Verify the wrapped key still decrypts before issuing a successor.
  try {
    decryptString(row.wrappedUserKeyCipher, getSessionKey());
  } catch {
    throw new NativeApiError("unauthorized", "Invalid refresh token.", 401);
  }

  const tokens = await issueTokenPair({
    userId: row.userId,
    deviceId: row.deviceId,
    wrappedUserKeyCipher: row.wrappedUserKeyCipher,
    rotatedFromId: row.id,
  });

  await prisma.nativeDevice.update({
    where: { id: row.deviceId },
    data: { lastSeenAt: new Date() },
  }).catch(() => undefined);

  return { deviceId: row.deviceId, tokens };
}

/** Extract the bearer token from an Authorization header. */
export function readNativeBearer(request: Request): string | null {
  const header = request.headers.get("authorization") ?? "";
  if (!header.toLowerCase().startsWith("bearer ")) return null;
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

const lastTouchByToken = new Map<string, number>();
const TOUCH_INTERVAL_MS = 60_000;

/**
 * Resolve the bearer token to an authenticated native context. Throws
 * NativeApiError with a precise code for expired/revoked/disabled states.
 */
export async function resolveNativeAuth(request: Request): Promise<NativeAuthContext> {
  await reloadAppSettings();
  const token = readNativeBearer(request);
  if (!token) {
    throw new NativeApiError("unauthorized", "Missing bearer token.", 401);
  }

  const row = await prisma.nativeToken.findUnique({
    where: { accessTokenHash: hashToken(token) },
    include: { device: true, user: true },
  });
  if (!row || row.revokedAt || row.device.revokedAt) {
    throw new NativeApiError("token_revoked", "Access token is no longer valid.", 401);
  }
  if (row.accessExpiresAt.getTime() <= Date.now()) {
    throw new NativeApiError("token_expired", "Access token expired.", 401);
  }

  const settings = getNativeSettings();
  if (!settings.enabled) {
    throw new NativeApiError("native_disabled", "The desktop app integration is disabled.", 403);
  }

  let userKey: Buffer;
  try {
    const userKeyBase64 = decryptString(row.wrappedUserKeyCipher, getSessionKey());
    userKey = decodeKeyFromBase64(userKeyBase64, "native wrapped user key");
  } catch {
    throw new NativeApiError("unauthorized", "Invalid access token.", 401);
  }

  const now = Date.now();
  const lastTouch = lastTouchByToken.get(row.id) ?? 0;
  if (now - lastTouch > TOUCH_INTERVAL_MS) {
    lastTouchByToken.set(row.id, now);
    void prisma.nativeToken
      .update({ where: { id: row.id }, data: { lastUsedAt: new Date() } })
      .catch(() => undefined);
    void prisma.nativeDevice
      .update({ where: { id: row.deviceId }, data: { lastSeenAt: new Date() } })
      .catch(() => undefined);
  }

  const auth: AuthContext = {
    userId: row.user.id,
    username: row.user.username,
    userKey,
    isGuest: false,
  };

  return {
    auth,
    device: row.device,
    tokenId: row.id,
    isAdmin: isAdminUsername(row.user.username),
  };
}

async function revokeNativeDeviceInternal(input: {
  userId: string;
  deviceId: string;
  reason: string;
  emitEvent?: boolean;
}): Promise<void> {
  const now = new Date();
  const existing = await prisma.nativeDevice.findFirst({
    where: { id: input.deviceId, userId: input.userId },
    select: { revokedAt: true },
  });
  const wasActive = existing !== null && existing.revokedAt === null;
  await prisma.nativeDevice.updateMany({
    where: { id: input.deviceId, userId: input.userId },
    data: { revokedAt: now },
  });
  await prisma.nativeToken.updateMany({
    where: { deviceId: input.deviceId, userId: input.userId, revokedAt: null },
    data: { revokedAt: now },
  });

  if (wasActive && input.emitEvent !== false) {
    // Best-effort: encrypt with an existing token row's wrapped key.
    const token = await prisma.nativeToken.findFirst({
      where: { deviceId: input.deviceId, userId: input.userId },
      orderBy: { createdAt: "desc" },
    });
    if (token) {
      try {
        const userKeyBase64 = decryptString(token.wrappedUserKeyCipher, getSessionKey());
        const userKey = decodeKeyFromBase64(userKeyBase64, "native wrapped user key");
        await createNativeEvent({
          userId: input.userId,
          deviceId: input.deviceId,
          type: "device.revoked",
          payload: { deviceId: input.deviceId, reason: input.reason },
          userKey,
        });
      } catch {
        // Device is already revoked; event delivery is best-effort.
      }
    }
  }
}

/** Revoke a device: invalidates every token and emits a device.revoked event. */
export async function revokeNativeDevice(input: {
  userId: string;
  deviceId: string;
  reason?: string;
}): Promise<boolean> {
  const device = await prisma.nativeDevice.findFirst({
    where: { id: input.deviceId, userId: input.userId },
    select: { id: true, revokedAt: true },
  });
  if (!device) return false;
  await revokeNativeDeviceInternal({
    userId: input.userId,
    deviceId: input.deviceId,
    reason: input.reason ?? "revoked",
  });
  return true;
}

/** Logout from the current device: revoke all of its tokens (idempotent). */
export async function logoutNativeDevice(ctx: NativeAuthContext): Promise<void> {
  await prisma.nativeToken.updateMany({
    where: { deviceId: ctx.device.id, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

/** Cleanup expired/revoked rows (called from the periodic maintenance sweep). */
export async function cleanupNativeTokens(): Promise<number> {
  const now = new Date();
  const result = await prisma.nativeToken.deleteMany({
    where: { refreshExpiresAt: { lte: now } },
  });
  return result.count;
}

/** Test hook to clear the in-memory touch throttle. */
export function resetNativeAuthThrottleForTests(): void {
  lastTouchByToken.clear();
}
