/**
 * Staging workspace file operations shared by the native cloud workspace
 * routes: manifest, quota enforcement, error mapping.
 */
import {
  NativeApiError,
  type StagingFileEntry,
  type StagingManifestResponse,
} from "@native-protocol";
import { getNativeSettings } from "@/lib/app-settings";
import { SandboxError, sandboxFileManifest } from "@/lib/agent/sandbox";

import type { StagingWorkspace } from "./staging";

export function mapSandboxError(error: unknown, fallbackMessage: string): NativeApiError {
  if (error instanceof NativeApiError) return error;
  if (error instanceof SandboxError) {
    const status = error.statusCode ?? 502;
    if (status === 404) return new NativeApiError("not_found", "File not found in workspace.", 404);
    if (status === 413) {
      return new NativeApiError("workspace_limit_exceeded", error.message, 413);
    }
    if (status === 422) {
      return new NativeApiError("payload_invalid", error.message, 422);
    }
    if (status === 400) {
      return new NativeApiError("workspace_path_invalid", error.message, 400);
    }
    return new NativeApiError("tool_execution_failed", error.message || fallbackMessage, 502);
  }
  const message = error instanceof Error ? error.message : fallbackMessage;
  if (/abort/i.test(message)) {
    return new NativeApiError("aborted", "Upload aborted.", 499);
  }
  return new NativeApiError("tool_execution_failed", message || fallbackMessage, 502);
}

export async function loadStagingManifest(input: {
  localChatId: string;
  staging: StagingWorkspace | null;
  updatedAt?: string;
  /** Include one extra entry (maxFiles + 1) so callers can detect overflow. */
  overflowProbe?: boolean;
}): Promise<StagingManifestResponse> {
  const settings = getNativeSettings();
  const limits = settings.cloudTools;
  if (!input.staging) {
    return {
      localChatId: input.localChatId,
      chatId: null,
      files: [],
      totalBytes: 0,
      maxFiles: limits.maxStagedFiles,
      maxStagedFileBytes: limits.maxStagedFileBytes,
      maxWorkspaceBytes: limits.maxWorkspaceBytes,
      ...(input.updatedAt ? { updatedAt: input.updatedAt } : {}),
    };
  }

  const manifest = await sandboxFileManifest(input.staging.sessionId, {
    maxFiles: limits.maxStagedFiles + (input.overflowProbe ? 1 : 0),
  });
  const files: StagingFileEntry[] = manifest.files.slice(0, limits.maxStagedFiles).map((file) => ({
    path: file.path,
    size: file.size,
    ...(file.mime_type ? { mimeType: file.mime_type } : {}),
    sha256: file.sha256,
    modifiedAt: file.modified_at,
  }));
  const totalBytes = manifest.files
    .slice(0, limits.maxStagedFiles)
    .reduce((sum, file) => sum + file.size, 0);
  return {
    localChatId: input.localChatId,
    chatId: input.staging.chatId,
    files,
    totalBytes,
    maxFiles: limits.maxStagedFiles,
    maxStagedFileBytes: limits.maxStagedFileBytes,
    maxWorkspaceBytes: limits.maxWorkspaceBytes,
    ...(input.updatedAt ? { updatedAt: input.updatedAt } : {}),
  };
}
