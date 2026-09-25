import { NextResponse } from "next/server";
import { z } from "zod";

import { registerUser, validateUsername } from "@/lib/auth";
import { getAppSettings, reloadAppSettings } from "@/lib/app-settings";
import { env } from "@/lib/env";
import { jsonError, requestIp } from "@/lib/http";
import { validatePasswordStrength } from "@/lib/password";
import { enforceRateLimit } from "@/lib/rate-limit";
import { requireCsrfHeader } from "@/lib/csrf";

const schema = z.object({
  username: z.string().min(3, "Username must be 3-32 characters.").max(32, "Username must be 3-32 characters."),
  password: z.string().min(10, "Password must be at least 10 characters.").max(128, "Password must be at most 128 characters."),
});

export async function POST(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  await reloadAppSettings();
  if (!getAppSettings().registrationEnabled) {
    return jsonError("Registration is disabled by configuration.", 403);
  }

  const ip = requestIp(request);
  const rateLimit = await enforceRateLimit(
    `register:${ip}`,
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
    const firstIssue = parsed.error.issues[0];
    const detail = firstIssue
      ? firstIssue.code === "invalid_type" && "received" in firstIssue && firstIssue.received === "undefined"
        ? `Missing field: ${firstIssue.path.join(".") ?? "body"}`
        : firstIssue.message
      : "Invalid request body";
    return jsonError(detail, 400);
  }

  const username = parsed.data.username.trim().toLowerCase();
  const password = parsed.data.password;

  if (!validateUsername(username)) {
    return jsonError("Username must be 3-32 chars and use letters, numbers, -, _, or .", 400);
  }

  if (!validatePasswordStrength(password)) {
    return jsonError(
      "Password must be 10+ chars and include uppercase, lowercase, and a number.",
      400,
    );
  }

  try {
    await registerUser(username, password);
    return NextResponse.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Registration failed.";
    return jsonError(message, 400);
  }
}
