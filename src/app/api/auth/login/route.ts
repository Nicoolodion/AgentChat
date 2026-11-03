import { NextResponse } from "next/server";
import { z } from "zod";

import { loginUser, writeSessionCookie } from "@/lib/auth";
import { enforceAuthRateLimit, resetAuthRateLimit } from "@/lib/auth-rate-limit";
import { env } from "@/lib/env";
import { jsonError, jsonRateLimited, requestIp } from "@/lib/http";
import { log } from "@/lib/logger";
import { requireCsrfHeader } from "@/lib/csrf";

// Login only needs "non-empty string" shapes. The registration password policy
// (10+ chars, character classes) must NOT run here: it would tell an
// unauthenticated caller the policy and distinguish validation failures from
// bad credentials on a login endpoint that otherwise leaks nothing.
const schema = z.object({
  username: z.string().min(1).max(128),
  password: z.string().min(1).max(1024),
});

export async function POST(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  if (!env.AUTH_REQUIRED) {
    return NextResponse.json({ ok: true, authRequired: false });
  }

  const ip = requestIp(request);
  const parsed = schema.safeParse(await request.json().catch(() => null));
  const username = parsed.success ? parsed.data.username : undefined;

  const rateLimit = await enforceAuthRateLimit("login", ip, username);
  if (!rateLimit.ok) {
    return jsonRateLimited(rateLimit.retryAfterSeconds);
  }

  if (!parsed.success) {
    // Same generic message as bad credentials: malformed bodies must not be a
    // distinguishable response class (see the schema comment above).
    return jsonError("Invalid username or password.", 401);
  }

  try {
    const session = await loginUser(parsed.data.username, parsed.data.password);
    await resetAuthRateLimit("login", ip, parsed.data.username);
    const response = NextResponse.json({ ok: true, username: session.username });
    writeSessionCookie(response, session.token);
    return response;
  } catch (error) {
    log.warn("Login failed.", {
      username: parsed.data.username,
      name: error instanceof Error ? error.name : undefined,
      message: error instanceof Error ? error.message : String(error),
    });
    return jsonError("Invalid username or password.", 401);
  }
}
