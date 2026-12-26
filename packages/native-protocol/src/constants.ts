/**
 * Native desktop protocol constants.
 *
 * Keep this package dependency-free: it is bundled by Next (server routes),
 * Vite (desktop renderer) and mirrored by serde types in the Rust core.
 */

export const NATIVE_PROTOCOL_VERSION = 1 as const;

/** Every native API request carries this header (and must match the server). */
export const NATIVE_PROTOCOL_HEADER = "x-agentchat-protocol";

/** Stable path prefix for the bearer-authenticated native API. */
export const NATIVE_API_PREFIX = "/api/native/v1";

/** SSE response headers shared by every streaming native endpoint. */
export const NATIVE_SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-store, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

export const REASONING_EFFORTS = ["low", "medium", "high", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const RUNTIME_MODES = ["local", "mixed", "cloud"] as const;
export type RuntimeMode = (typeof RUNTIME_MODES)[number];

export const PERMISSION_MODES = ["ask", "accept_edits", "plan", "full_access"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const PLATFORMS = ["linux", "windows", "macos", "other"] as const;
export type NativePlatform = (typeof PLATFORMS)[number];

export function isValidProtocolHeader(value: string | null | undefined): boolean {
  if (!value) return false;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed === NATIVE_PROTOCOL_VERSION;
}
