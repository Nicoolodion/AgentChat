import { z } from "zod";

import { PLATFORMS, type NativeLoginResponse } from "@native-protocol";
import { log } from "@/lib/logger";
import { requestIp } from "@/lib/http";

import { loginNativeDevice } from "@/lib/native/device-auth";
import {
  checkNativeProtocol,
  nativeError,
  nativeJson,
  readNativeJson,
  toNativeErrorResponse,
} from "@/lib/native/http";
import { NATIVE_RATE_LIMITS, consumeNativeRateLimit } from "@/lib/native/rate-limit";

export const dynamic = "force-dynamic";

const loginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(512),
  installId: z.string().trim().min(8).max(128),
  deviceName: z.string().trim().min(1).max(80),
  platform: z.enum(PLATFORMS),
  appVersion: z.string().trim().min(1).max(40),
});

/**
 * POST /api/native/v1/auth/login
 * Username + password => device token pair (bearer only, no cookies, no CSRF).
 */
export async function POST(request: Request) {
  try {
    const protocolError = checkNativeProtocol(request);
    if (protocolError) return protocolError;

    const parsed = loginSchema.safeParse(await readNativeJson(request, 16 * 1024));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return nativeError(
        "invalid_request",
        issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid login payload.",
        400,
      );
    }

    const ip = requestIp(request);
    await consumeNativeRateLimit(
      `auth:login:ip:${ip}`,
      NATIVE_RATE_LIMITS.loginPerIp.max,
      NATIVE_RATE_LIMITS.loginPerIp.windowSeconds,
    );
    await consumeNativeRateLimit(
      `auth:login:user:${parsed.data.username.toLowerCase()}`,
      NATIVE_RATE_LIMITS.loginPerUsername.max,
      NATIVE_RATE_LIMITS.loginPerUsername.windowSeconds,
    );

    const result = await loginNativeDevice(parsed.data);
    return nativeJson<NativeLoginResponse>(result, 200);
  } catch (error) {
    log.warn("Native login failed.", {
      name: error instanceof Error ? error.name : typeof error,
      code: (error as { code?: string }).code,
    });
    return toNativeErrorResponse(error, "native-login");
  }
}
