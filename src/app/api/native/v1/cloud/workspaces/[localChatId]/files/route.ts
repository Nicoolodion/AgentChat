import {
  NativeApiError,
  type StagingFileEntry,
  type StagingManifestResponse,
} from "@native-protocol";
import { getNativeSettings, reloadAppSettings } from "@/lib/app-settings";
import { prisma } from "@/lib/prisma";
import {
  sandboxFileDelete,
  sandboxFileStreamUpload,
} from "@/lib/agent/sandbox";

import { requireNativeRequest, nativeJson, toNativeErrorResponse } from "@/lib/native/http";
import { normalizeWorkspacePath } from "@/lib/native/paths";
import { NATIVE_RATE_LIMITS, consumeNativeRateLimit } from "@/lib/native/rate-limit";
import {
  findStagingWorkspace,
  releaseStagingWorkspace,
  resolveStagingWorkspace,
  withStagingLock,
} from "@/lib/native/staging";
import { loadStagingManifest, mapSandboxError } from "@/lib/native/staging-files";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

class StagingLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StagingLimitError";
  }
}

function readSha256Param(request: Request, url: URL): string | undefined {
  const raw =
    url.searchParams.get("sha256") ?? request.headers.get("x-sandbox-sha256") ?? undefined;
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = raw.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new NativeApiError("invalid_request", "Invalid sha256; expected 64 hex characters.", 400);
  }
  return value;
}

function limitedUploadBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): { stream: ReadableStream<Uint8Array>; exceeded: () => boolean } {
  let seen = 0;
  let exceeded = false;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > maxBytes) {
        exceeded = true;
        controller.error(new StagingLimitError("Staging upload exceeds the remaining workspace allowance."));
        return;
      }
      controller.enqueue(chunk);
    },
  });
  return {
    stream: body.pipeThrough(limiter),
    exceeded: () => exceeded,
  };
}

/**
 * GET /api/native/v1/cloud/workspaces/:localChatId/files
 * Recursive staging manifest (paths, sizes, SHA-256, bytes/count limits).
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ localChatId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  try {
    const { localChatId } = await context.params;
    const staging = await findStagingWorkspace({
      userId: ctx.auth.userId,
      deviceId: ctx.device.id,
      localChatId,
    });
    const chat = staging
      ? await prisma.chat.findUnique({
          where: { id: staging.chatId },
          select: { updatedAt: true },
        })
      : null;
    const manifest = await loadStagingManifest({
      localChatId,
      staging,
      updatedAt: chat?.updatedAt.toISOString(),
    });
    return nativeJson<StagingManifestResponse>(manifest, 200);
  } catch (error) {
    return toNativeErrorResponse(mapSandboxError(error, "Could not read staging manifest."), "native-staging-files");
  }
}

/**
 * PUT /api/native/v1/cloud/workspaces/:localChatId/files?path=<rel>&sha256=<hex>
 * Raw streaming upload into the staging workspace (creates it lazily).
 */
export async function PUT(
  request: Request,
  context: { params: Promise<{ localChatId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  try {
    await reloadAppSettings();
    const settings = getNativeSettings();
    if (!settings.cloudTools.enabled) {
      throw new NativeApiError("tool_not_allowed", "Cloud staging is disabled.", 403);
    }
    const { localChatId } = await context.params;
    const url = new URL(request.url);
    const relPath = normalizeWorkspacePath(url.searchParams.get("path"), "path");
    const expectedSha = readSha256Param(request, url);

    const contentLength = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > settings.cloudTools.maxStagedFileBytes) {
      throw new NativeApiError(
        "payload_too_large",
        `File exceeds the ${settings.cloudTools.maxStagedFileBytes}-byte staging file cap.`,
        413,
        { details: { maxStagedFileBytes: settings.cloudTools.maxStagedFileBytes } },
      );
    }

    await consumeNativeRateLimit(
      `staging:upload:${ctx.device.id}`,
      NATIVE_RATE_LIMITS.uploadPerDevice.max,
      NATIVE_RATE_LIMITS.uploadPerDevice.windowSeconds,
    );

    const staging = await resolveStagingWorkspace({
      userId: ctx.auth.userId,
      deviceId: ctx.device.id,
      localChatId,
      userKey: ctx.auth.userKey,
    });

    const result = await withStagingLock(`staging:${staging.sessionId}`, async () => {
      const manifest = await loadStagingManifest({
        localChatId,
        staging,
        overflowProbe: true,
      });
      const existing = manifest.files.find((file) => file.path === relPath);
      if (!existing && manifest.files.length >= manifest.maxFiles) {
        throw new NativeApiError(
          "workspace_limit_exceeded",
          `Staging workspace file cap reached (${manifest.maxFiles}).`,
          413,
          { details: { maxStagedFiles: manifest.maxFiles } },
        );
      }
      const remainingWorkspace =
        manifest.maxWorkspaceBytes - (manifest.totalBytes - (existing?.size ?? 0));
      if (remainingWorkspace <= 0) {
        throw new NativeApiError(
          "workspace_limit_exceeded",
          `Staging workspace byte cap reached (${manifest.maxWorkspaceBytes}).`,
          413,
          { details: { maxWorkspaceBytes: manifest.maxWorkspaceBytes } },
        );
      }
      const maxBytes = Math.min(manifest.maxStagedFileBytes, remainingWorkspace);

      const source = request.body;
      let uploadBody: ReadableStream<Uint8Array> | Uint8Array;
      let exceeded: (() => boolean) | undefined;
      if (source) {
        const limited = limitedUploadBody(source, maxBytes);
        uploadBody = limited.stream;
        exceeded = limited.exceeded;
      } else {
        uploadBody = new Uint8Array(0);
      }

      try {
        const uploaded = await sandboxFileStreamUpload(staging.sessionId, relPath, uploadBody, {
          sha256: expectedSha,
          signal: request.signal,
          timeoutMs: 30 * 60 * 1000,
        });
        const file: StagingFileEntry = {
          path: relPath,
          size: uploaded.size,
          sha256: uploaded.sha256,
        };
        return {
          file,
          totalBytes: manifest.totalBytes - (existing?.size ?? 0) + uploaded.size,
          fileCount: manifest.files.length + (existing ? 0 : 1),
        };
      } catch (error) {
        if (exceeded?.() || error instanceof StagingLimitError) {
          throw new NativeApiError(
            "workspace_limit_exceeded",
            "Staging upload exceeds the remaining workspace allowance.",
            413,
            { details: { maxBytes } },
          );
        }
        throw mapSandboxError(error, "Staging upload failed.");
      }
    });

    await prisma.chat
      .update({ where: { id: staging.chatId }, data: { updatedAt: new Date() } })
      .catch(() => undefined);

    return nativeJson(
      {
        file: result.file,
        totalBytes: result.totalBytes,
        fileCount: result.fileCount,
      },
      201,
    );
  } catch (error) {
    return toNativeErrorResponse(mapSandboxError(error, "Staging upload failed."), "native-staging-upload");
  }
}

/**
 * DELETE /api/native/v1/cloud/workspaces/:localChatId/files?path=<rel>
 * Deletes one staged file; with no `path`, releases the whole staging workspace.
 */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ localChatId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  try {
    const { localChatId } = await context.params;
    const url = new URL(request.url);
    const rawPath = url.searchParams.get("path");
    if (rawPath === null || rawPath === "") {
      const released = await releaseStagingWorkspace({
        userId: ctx.auth.userId,
        deviceId: ctx.device.id,
        localChatId,
      });
      return nativeJson({ ok: true, released }, 200);
    }
    const relPath = normalizeWorkspacePath(rawPath, "path");
    const staging = await findStagingWorkspace({
      userId: ctx.auth.userId,
      deviceId: ctx.device.id,
      localChatId,
    });
    if (!staging) {
      throw new NativeApiError("not_found", "Staging workspace not found.", 404);
    }
    try {
      await sandboxFileDelete(staging.sessionId, relPath);
    } catch (error) {
      throw mapSandboxError(error, "Could not delete staged file.");
    }
    await prisma.chat
      .update({ where: { id: staging.chatId }, data: { updatedAt: new Date() } })
      .catch(() => undefined);
    return nativeJson({ ok: true, path: relPath }, 200);
  } catch (error) {
    return toNativeErrorResponse(mapSandboxError(error, "Could not delete staged file."), "native-staging-delete");
  }
}
