/** Structured error codes + envelope shared by every native API route. */

export const NATIVE_ERROR_CODES = [
  "unauthorized",
  "token_expired",
  "token_revoked",
  "forbidden",
  "not_found",
  "invalid_request",
  "protocol_mismatch",
  "native_disabled",
  "version_too_old",
  "auth_disabled",
  "admin_required",
  "model_not_allowed",
  "chat_not_found",
  "chat_owned_by_desktop",
  "chat_detached",
  "chat_staging",
  "run_active",
  "session_not_found",
  "handoff_not_found",
  "handoff_idempotency_conflict",
  "handoff_state_conflict",
  "handoff_expired",
  "handoff_lease_lost",
  "handoff_hash_mismatch",
  "manifest_mismatch",
  "workspace_path_invalid",
  "workspace_limit_exceeded",
  "tool_not_allowed",
  "tool_execution_failed",
  "task_not_found",
  "task_limit_reached",
  "task_disabled",
  "quota_exceeded",
  "rate_limited",
  "payload_too_large",
  "payload_invalid",
  "unsupported_media",
  "inference_failed",
  "provider_error",
  "aborted",
  "conflict",
  "internal_error",
] as const;

export type NativeErrorCode = (typeof NATIVE_ERROR_CODES)[number];

export type NativeErrorBody = {
  code: NativeErrorCode;
  message: string;
  details?: Record<string, unknown>;
  retryAfterSeconds?: number;
};

export type NativeErrorEnvelope = {
  error: NativeErrorBody;
};

/** Minimal error class shared by server adapters (throws -> envelope). */
export class NativeApiError extends Error {
  readonly code: NativeErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;
  readonly retryAfterSeconds?: number;

  constructor(
    code: NativeErrorCode,
    message: string,
    status: number,
    options?: { details?: Record<string, unknown>; retryAfterSeconds?: number },
  ) {
    super(message);
    this.name = "NativeApiError";
    this.code = code;
    this.status = status;
    this.details = options?.details;
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }

  toEnvelope(): NativeErrorEnvelope {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
        ...(this.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: this.retryAfterSeconds }
          : {}),
      },
    };
  }
}

export function isNativeErrorEnvelope(value: unknown): value is NativeErrorEnvelope {
  if (!value || typeof value !== "object") return false;
  const err = (value as { error?: unknown }).error;
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  return (
    typeof e.code === "string" &&
    (NATIVE_ERROR_CODES as readonly string[]).includes(e.code) &&
    typeof e.message === "string"
  );
}
