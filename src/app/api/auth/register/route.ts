import { NextResponse } from "next/server";
import { z } from "zod";

import { registerUser, validateUsername } from "@/lib/auth";
import { enforceAuthRateLimit, resetAuthRateLimit } from "@/lib/auth-rate-limit";
import { getAppSettings, reloadAppSettings } from "@/lib/app-settings";
import { jsonError, jsonRateLimited, requestIp } from "@/lib/http";
import { log } from "@/lib/logger";
import { validatePasswordStrength } from "@/lib/password";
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
  const parsed = schema.safeParse(await request.json().catch(() => null));
  const requestedUsername = parsed.success ? parsed.data.username : undefined;

  const rateLimit = await enforceAuthRateLimit("register", ip, requestedUsername);
  if (!rateLimit.ok) {
    return jsonRateLimited(rateLimit.retryAfterSeconds);
  }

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
    await resetAuthRateLimit("register", ip, username);
    return NextResponse.json({ ok: true });
  } catch (error) {
    // Return a generic message so callers cannot enumerate accounts via
    // "Username already exists." — mirror how login reports failures.
    log.warn("Registration failed.", {
      username,
      name: error instanceof Error ? error.name : undefined,
      message: error instanceof Error ? error.message : String(error),
    });
    return jsonError("Registration failed. Please try again.", 400);
  }
}
