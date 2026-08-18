import { NextResponse } from "next/server";
import { z } from "zod";

import { loginUser, writeSessionCookie } from "@/lib/auth";
import { env } from "@/lib/env";
import { jsonError, requestIp } from "@/lib/http";
import { log } from "@/lib/logger";
import { enforceRateLimit } from "@/lib/rate-limit";
import { requireCsrfHeader } from "@/lib/csrf";

const schema = z.object({
  username: z.string().min(3, "Username must be 3-32 characters.").max(32, "Username must be 3-32 characters."),
  password: z.string().min(10, "Password must be at least 10 characters.").max(128, "Password must be at most 128 characters."),
});

export async function POST(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  if (!env.AUTH_REQUIRED) {
    return NextResponse.json({ ok: true, authRequired: false });
  }

  const ip = requestIp(request);
  const rateLimit = await enforceRateLimit(
    `login:${ip}`,
    env.RATE_LIMIT_MAX_REQUESTS,
    env.RATE_LIMIT_WINDOW_SECONDS,
  );

  if (!rateLimit.ok) {
    return NextResponse.json(
      { error: `Too many attempts. Retry in ${rateLimit.retryAfterSeconds}s.` },
      { status: 429 },
    );
  }

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    // Surface the specific validation problem instead of a generic 400 so the
    // user can tell what to fix (or whether the request body was mangled by a
    // proxy / basic-auth layer in front of the app).
    const firstIssue = parsed.error.issues[0];
    const detail = firstIssue
      ? firstIssue.code === "invalid_type" && "received" in firstIssue && firstIssue.received === "undefined"
        ? `Missing field: ${firstIssue.path.join(".") ?? "body"}`
        : firstIssue.message
      : "Invalid request body";
    return jsonError(detail, 400);
  }

  try {
    const session = await loginUser(parsed.data.username, parsed.data.password);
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
