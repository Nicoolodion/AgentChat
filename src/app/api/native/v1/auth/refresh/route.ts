import { z } from "zod";

import type { NativeRefreshResponse } from "@native-protocol";
import { requestIp } from "@/lib/http";

import { refreshNativeTokens } from "@/lib/native/device-auth";
import {
  checkNativeProtocol,
  nativeError,
  nativeJson,
  readNativeJson,
  toNativeErrorResponse,
} from "@/lib/native/http";
import { NATIVE_RATE_LIMITS, consumeNativeRateLimit } from "@/lib/native/rate-limit";

export const dynamic = "force-dynamic";

const refreshSchema = z.object({
  refreshToken: z.string().min(20).max(256),
});

/** POST /api/native/v1/auth/refresh — rotate a refresh token for a fresh pair. */
export async function POST(request: Request) {
  try {
    const protocolError = checkNativeProtocol(request);
    if (protocolError) return protocolError;

    const parsed = refreshSchema.safeParse(await readNativeJson(request, 4 * 1024));
    if (!parsed.success) {
      return nativeError("invalid_request", "Invalid refresh payload.", 400);
    }

    await consumeNativeRateLimit(
      `auth:refresh:ip:${requestIp(request)}`,
      NATIVE_RATE_LIMITS.refreshPerIp.max,
      NATIVE_RATE_LIMITS.refreshPerIp.windowSeconds,
    );

    const result = await refreshNativeTokens(parsed.data.refreshToken);
    return nativeJson<NativeRefreshResponse>(result, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-refresh");
  }
}
