import { NextResponse } from "next/server";

import { NATIVE_PROTOCOL_VERSION, type NativeHealthResponse } from "@native-protocol";
import { getNativeSettings, reloadAppSettings } from "@/lib/app-settings";
import { env } from "@/lib/env";
import { APP_VERSION } from "@/lib/version";

export const dynamic = "force-dynamic";

/** GET /api/native/v1/health — unauthenticated liveness + protocol discovery. */
export async function GET() {
  await reloadAppSettings();
  const settings = getNativeSettings();
  const body: NativeHealthResponse & { authRequired: boolean } = {
    ok: true,
    protocolVersion: NATIVE_PROTOCOL_VERSION,
    serverVersion: APP_VERSION,
    nativeEnabled: settings.enabled && env.AUTH_REQUIRED,
    minAppVersion: settings.minAppVersion,
    serverTime: new Date().toISOString(),
    authRequired: env.AUTH_REQUIRED,
  };
  return NextResponse.json(body, {
    headers: { "Cache-Control": "no-store" },
  });
}
