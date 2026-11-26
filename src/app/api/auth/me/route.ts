import { NextResponse } from "next/server";

import { isAdminIdentity } from "@/lib/admin";
import { getAppSettings, reloadAppSettings } from "@/lib/app-settings";
import { env } from "@/lib/env";
import { resolveAuthContext } from "@/lib/auth";
import { sandboxHealthCheck } from "@/lib/agent/sandbox";
import { normalizeDefaultModel, isModelAllowedForViewer, reloadProviders } from "@/lib/providers";

let sandboxHealthCache: { ts: number; online: boolean } | null = null;
const SANDBOX_HEALTH_TTL_MS = 30_000;

/**
 * Refresh the sandbox-health cache without blocking the caller. `/api/auth/me`
 * is the first request the workspace fires on boot, so it must never wait on a
 * slow/unreachable sandbox — the UI renders immediately and picks up the real
 * status on a later call.
 */
function refreshSandboxHealthInBackground(): void {
  void sandboxHealthCheck()
    .then((online) => {
      sandboxHealthCache = { ts: Date.now(), online };
    })
    .catch(() => {
      sandboxHealthCache = { ts: Date.now(), online: false };
    });
}

export async function GET(request: Request) {
  const auth = await resolveAuthContext(request);
  await reloadAppSettings();
  const settings = getAppSettings();

  // Unauthenticated callers get the minimum the login page needs. Model ids,
  // routing prefixes, sandbox state and admin identity are post-auth facts —
  // exposing them here gives an anonymous visitor a free map of the backend.
  if (!auth) {
    return NextResponse.json({
      authenticated: false,
      authRequired: env.AUTH_REQUIRED,
      registrationEnabled: settings.registrationEnabled,
      user: null,
    });
  }

  let sandboxOnline = false;
  if (env.AGENT_ENABLED) {
    const now = Date.now();
    if (sandboxHealthCache && now - sandboxHealthCache.ts < SANDBOX_HEALTH_TTL_MS) {
      // Fresh enough: serve it.
      sandboxOnline = sandboxHealthCache.online;
    } else if (sandboxHealthCache) {
      // Stale: serve the last known value and refresh in the background.
      sandboxOnline = sandboxHealthCache.online;
      refreshSandboxHealthInBackground();
    } else {
      // Cold: report offline for now; the next call has the real value.
      refreshSandboxHealthInBackground();
    }
  }

  const isAdmin = isAdminIdentity(auth);
  // Ensure the admin-only access check below sees the current provider config;
  // a cold snapshot would let an admin-only default leak to non-admins.
  await reloadProviders();
  const configuredDefault = normalizeDefaultModel(settings.models.default);

  return NextResponse.json({
    authenticated: true,
    authRequired: env.AUTH_REQUIRED,
    registrationEnabled: settings.registrationEnabled,
    agentEnabled: env.AGENT_ENABLED,
    sandboxOnline,
    isAdmin,
    // The configured default model, resolved server-side. Boot uses this to
    // start a new chat before the (network-bound) provider catalog loads, so
    // the workspace is never held at "booting workspace" by /api/models.
    // Admin-only defaults are omitted for other users so the client falls
    // through to /api/models' filtered default instead.
    defaultModel: isModelAllowedForViewer(configuredDefault, isAdmin) ? configuredDefault : "",
    user: {
      id: auth.userId,
      username: auth.username,
      isGuest: auth.isGuest,
    },
  });
}
