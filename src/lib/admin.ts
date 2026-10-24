/**
 * Admin area authentication.
 *
 * Two independent gates protect the admin panel:
 *   1. Identity — the logged-in account's username must equal ADMIN_USERNAME
 *      (an env-configured, already-registered account). Checked server-side
 *      from the session, never from client input.
 *   2. Unlock — the admin password (Argon2id hash in ADMIN_PASSWORD_HASH)
 *      must be re-entered for every panel visit. A short-lived, HttpOnly
 *      cookie signed with SESSION_ENCRYPTION_KEY carries the unlock state;
 *      it is bound to the admin's userId and expires after
 *      ADMIN_UNLOCK_TTL_MS.
 *
 * When ADMIN_USERNAME / ADMIN_PASSWORD_HASH are unset the admin area does not
 * exist at all: every guard fails closed.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import type { AuthContext } from "@/lib/auth";
import { readCookieFromRequest, resolveAuthContext } from "@/lib/auth";
import { env } from "@/lib/env";
import { getSessionKey } from "@/lib/keys";
import { log } from "@/lib/logger";
import { verifyPasswordHash } from "@/lib/password";

/** How long one password entry keeps the panel unlocked. */
export const ADMIN_UNLOCK_TTL_MS = 30 * 60 * 1000;
const TOKEN_VERSION = "v1";

export function adminConfigured(): boolean {
  return Boolean(env.ADMIN_USERNAME?.trim() && env.ADMIN_PASSWORD_HASH?.trim());
}

/** Normalized admin username, or null when the admin area is not configured. */
export function adminUsername(): string | null {
  if (!adminConfigured()) return null;
  return env.ADMIN_USERNAME!.trim().toLowerCase();
}

/** Whether a username belongs to the configured admin account. */
export function isAdminUsername(username: string | null | undefined): boolean {
  const admin = adminUsername();
  return admin !== null && (username ?? "").trim().toLowerCase() === admin;
}

/** Whether this authenticated context belongs to the admin account. */
export function isAdminIdentity(auth: AuthContext | null | undefined): boolean {
  return Boolean(auth) && isAdminUsername(auth!.username);
}

function unlockSigningKey(): Buffer {
  // Derive a dedicated key from the session-encryption key so the unlock cookie
  // can never be forged without server-side secrets.
  return createHmac("sha256", getSessionKey()).update("admin-unlock-v1").digest();
}

function sign(payload: string): string {
  return createHmac("sha256", unlockSigningKey()).update(payload).digest("base64url");
}

/** Create a signed unlock token for a userId (exported for tests). */
export function createAdminUnlockToken(userId: string, now: number = Date.now()): string {
  const expiresAt = now + ADMIN_UNLOCK_TTL_MS;
  const payload = `${TOKEN_VERSION}.${Buffer.from(userId, "utf8").toString("base64url")}.${expiresAt}`;
  return `${payload}.${sign(payload)}`;
}

/** Verify an unlock token for a userId and the current time. */
export function verifyAdminUnlockToken(
  token: string | null | undefined,
  userId: string,
  now: number = Date.now(),
): boolean {
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 4) return false;
  const [version, encodedUserId, expiresRaw, signature] = parts;
  if (version !== TOKEN_VERSION) return false;

  const expected = sign(`${version}.${encodedUserId}.${expiresRaw}`);
  const provided = Buffer.from(signature);
  const expectedBuf = Buffer.from(expected);
  if (provided.length !== expectedBuf.length || !timingSafeEqual(provided, expectedBuf)) {
    return false;
  }

  const expiresAt = Number.parseInt(expiresRaw, 10);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;

  let decodedUserId: string;
  try {
    decodedUserId = Buffer.from(encodedUserId, "base64url").toString("utf8");
  } catch {
    return false;
  }
  return decodedUserId === userId;
}

export function adminUnlockCookieName(): string {
  return `${env.COOKIE_NAME}_admin`;
}

function cookieOptions(maxAgeSeconds: number) {
  return {
    name: adminUnlockCookieName(),
    path: "/",
    httpOnly: true,
    sameSite: "lax" as const,
    secure: env.COOKIE_SECURE ?? process.env.NODE_ENV === "production",
    maxAge: maxAgeSeconds,
  };
}

export function writeAdminUnlockCookie(response: NextResponse, userId: string): void {
  response.cookies.set({
    ...cookieOptions(Math.floor(ADMIN_UNLOCK_TTL_MS / 1000)),
    value: createAdminUnlockToken(userId),
  });
}

export function clearAdminUnlockCookie(response: NextResponse): void {
  response.cookies.set({ ...cookieOptions(0), value: "" });
}

/** Verify the admin password against the configured Argon2id hash. */
export async function verifyAdminPassword(password: string): Promise<boolean> {
  if (!adminConfigured()) return false;
  return verifyPasswordHash(password, env.ADMIN_PASSWORD_HASH!);
}

/** Server-component unlock check (reads the request cookie jar). */
export async function isAdminUnlocked(userId: string): Promise<boolean> {
  const cookieStore = await cookies();
  const token = cookieStore.get(adminUnlockCookieName())?.value ?? null;
  return verifyAdminUnlockToken(token, userId);
}

type AdminGuardResult =
  | { ok: true; auth: AuthContext }
  | { ok: false; response: NextResponse };

/** Guard for admin API routes that need identity only (e.g. unlock). */
export async function requireAdminIdentity(request: Request): Promise<AdminGuardResult> {
  const auth = await resolveAuthContext(request);
  if (!auth || !isAdminIdentity(auth)) {
    // 404 (not 403) so a non-admin cannot even confirm the admin area exists.
    return { ok: false, response: NextResponse.json({ error: "Not found." }, { status: 404 }) };
  }
  return { ok: true, auth };
}

/** Guard for admin API routes: admin identity + a live unlock cookie. */
export async function requireAdminApi(request: Request): Promise<AdminGuardResult> {
  const identity = await requireAdminIdentity(request);
  if (!identity.ok) return identity;

  const token = readCookieFromRequest(request, adminUnlockCookieName());
  if (!verifyAdminUnlockToken(token, identity.auth.userId)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Admin panel is locked.", code: "admin_locked" },
        { status: 401 },
      ),
    };
  }
  return identity;
}

/** Structured audit line for sensitive admin actions. */
export function logAdminAction(action: string, fields?: Record<string, unknown>): void {
  log.info(`[Admin] ${action}`, fields);
}
