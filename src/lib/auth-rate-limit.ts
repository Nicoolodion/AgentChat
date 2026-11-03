import { createHash } from "node:crypto";

import { enforceRateLimit, resetRateLimit } from "@/lib/rate-limit";

export type AuthRateLimitScope = "login" | "register";

const IP_MAX_ATTEMPTS = 20;
const ACCOUNT_MAX_ATTEMPTS = 8;
const WINDOW_SECONDS = 15 * 60;

function ipKey(scope: AuthRateLimitScope, ip: string): string {
  return `auth:${scope}:ip:${ip}`;
}

function accountKey(scope: AuthRateLimitScope, username: string): string {
  const digest = createHash("sha256")
    .update(username.trim().toLowerCase())
    .digest("base64url");
  return `auth:${scope}:account:${digest}`;
}

export async function enforceAuthRateLimit(
  scope: AuthRateLimitScope,
  ip: string,
  username?: string,
): Promise<{ ok: boolean; retryAfterSeconds: number }> {
  const ipResult = await enforceRateLimit(ipKey(scope, ip), IP_MAX_ATTEMPTS, WINDOW_SECONDS);
  if (!ipResult.ok) return ipResult;

  if (!username) return { ok: true, retryAfterSeconds: 0 };

  return enforceRateLimit(accountKey(scope, username), ACCOUNT_MAX_ATTEMPTS, WINDOW_SECONDS);
}

export async function resetAuthRateLimit(
  scope: AuthRateLimitScope,
  ip: string,
  username?: string,
): Promise<void> {
  const keys = [ipKey(scope, ip)];
  if (username) keys.push(accountKey(scope, username));
  await Promise.all(keys.map((key) => resetRateLimit(key)));
}
