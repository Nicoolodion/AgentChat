/** Shared Next.js response/error helpers for `/api/native/v1/*` routes. */
import { NextResponse } from "next/server";
import { ZodError } from "zod";

import {
  NATIVE_PROTOCOL_HEADER,
  NATIVE_PROTOCOL_VERSION,
  NativeApiError,
  type NativeErrorCode,
} from "@native-protocol";
import { log } from "@/lib/logger";

import { resolveNativeAuth, type NativeAuthContext } from "./device-auth";

export function nativeJson<T>(data: T, status = 200, init?: ResponseInit): NextResponse {
  return NextResponse.json(data, {
    ...init,
    status,
    headers: {
      "Cache-Control": "no-store",
      ...(init?.headers ?? {}),
    },
  });
}

export function nativeError(
  code: NativeErrorCode,
  message: string,
  status: number,
  options?: { details?: Record<string, unknown>; retryAfterSeconds?: number; headers?: Record<string, string> },
): NextResponse {
  const body = new NativeApiError(code, message, status, options).toEnvelope();
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      ...(options?.retryAfterSeconds !== undefined
        ? { "Retry-After": String(options.retryAfterSeconds) }
        : {}),
      ...(options?.headers ?? {}),
    },
  });
}

/**
 * Every native request must send X-AgentChat-Protocol matching the server's
 * protocol version; mismatch/missing => 426 Upgrade Required.
 */
export function checkNativeProtocol(request: Request): NextResponse | null {
  const raw = request.headers.get(NATIVE_PROTOCOL_HEADER);
  const parsed = raw === null ? Number.NaN : Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed !== NATIVE_PROTOCOL_VERSION) {
    return nativeError(
      "protocol_mismatch",
      `Unsupported protocol version. This server speaks protocol v${NATIVE_PROTOCOL_VERSION}.`,
      426,
      { details: { supported: NATIVE_PROTOCOL_VERSION, received: raw ?? null } },
    );
  }
  return null;
}

export type NativeGuardResult =
  | { ok: true; ctx: NativeAuthContext }
  | { ok: false; response: NextResponse };

/** Protocol check + bearer auth in one guard used by every authenticated route. */
export async function requireNativeRequest(
  request: Request,
  opts?: { skipProtocolCheck?: boolean },
): Promise<NativeGuardResult> {
  if (!opts?.skipProtocolCheck) {
    const protocolError = checkNativeProtocol(request);
    if (protocolError) return { ok: false, response: protocolError };
  }
  try {
    const ctx = await resolveNativeAuth(request);
    return { ok: true, ctx };
  } catch (error) {
    return { ok: false, response: toNativeErrorResponse(error, "native-auth") };
  }
}

export function toNativeErrorResponse(error: unknown, context = "native-api"): NextResponse {
  if (error instanceof NativeApiError) {
    return nativeError(error.code, error.message, error.status, {
      details: error.details,
      retryAfterSeconds: error.retryAfterSeconds,
    });
  }
  if (error instanceof ZodError) {
    const issue = error.issues[0];
    return nativeError(
      "invalid_request",
      issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid request body.",
      400,
    );
  }
  const prismaCode = (error as { code?: unknown } | null)?.code;
  if (prismaCode === "P2002") {
    return nativeError("conflict", "Resource already exists.", 409);
  }
  if (prismaCode === "P2025") {
    return nativeError("not_found", "Resource not found.", 404);
  }
  log.error(`[${context}] unexpected error`, {
    name: error instanceof Error ? error.name : typeof error,
    message: error instanceof Error ? error.message : String(error),
  });
  return nativeError("internal_error", "Internal server error.", 500);
}

/** Read + size-cap a JSON request body. Returns null when invalid JSON. */
export async function readNativeJson(request: Request, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new NativeApiError("payload_too_large", "Request body is too large.", 413);
  }
  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > maxBytes) {
    throw new NativeApiError("payload_too_large", "Request body is too large.", 413);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new NativeApiError("invalid_request", "Invalid JSON body.", 400);
  }
}
