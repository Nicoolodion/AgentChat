import type { NativeLogoutResponse } from "@native-protocol";

import { logoutNativeDevice } from "@/lib/native/device-auth";
import { nativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";

export const dynamic = "force-dynamic";

/** POST /api/native/v1/auth/logout — revoke the current device's tokens (idempotent). */
export async function POST(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    await logoutNativeDevice(guard.ctx);
    return nativeJson<NativeLogoutResponse>({ ok: true }, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-logout");
  }
}
