/** Rate-limit wrappers for native API routes (per IP, device, token, user). */
import { NativeApiError } from "@native-protocol";
import { enforceRateLimit } from "@/lib/rate-limit";

export async function consumeNativeRateLimit(
  key: string,
  maxRequests: number,
  windowSeconds: number,
): Promise<void> {
  if (maxRequests <= 0) return;
  const result = await enforceRateLimit(`native:${key}`, maxRequests, windowSeconds);
  if (!result.ok) {
    throw new NativeApiError("rate_limited", "Too many requests. Please slow down.", 429, {
      retryAfterSeconds: result.retryAfterSeconds,
    });
  }
}

export const NATIVE_RATE_LIMITS = {
  loginPerIp: { max: 15, windowSeconds: 60 },
  loginPerUsername: { max: 10, windowSeconds: 60 },
  refreshPerIp: { max: 60, windowSeconds: 60 },
  uploadPerDevice: { max: 120, windowSeconds: 60 },
  cloudToolPerDevice: { max: 120, windowSeconds: 60 },
  cloudTaskPerDevice: { max: 20, windowSeconds: 60 },
  handoffPerDevice: { max: 60, windowSeconds: 60 },
  eventsConnectPerDevice: { max: 60, windowSeconds: 60 },
} as const;
