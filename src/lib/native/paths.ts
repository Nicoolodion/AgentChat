/** Path validation helpers for native staging/handoff file APIs. */
import { NativeApiError } from "@native-protocol";

const MAX_PATH_LENGTH = 1024;
const MAX_SEGMENTS = 32;

/**
 * Validate a client-supplied workspace-relative POSIX path.
 * Rejects traversal, absolute paths, backslashes, NUL/control characters,
 * trailing slashes, and reserved sandbox temp prefixes.
 */
export function normalizeWorkspacePath(raw: unknown, label = "path"): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new NativeApiError("workspace_path_invalid", `Missing ${label}.`, 400);
  }
  if (raw.length > MAX_PATH_LENGTH) {
    throw new NativeApiError("workspace_path_invalid", `${label} is too long.`, 400);
  }
  if (raw.includes("\0") || /[\x00-\x1f\x7f]/.test(raw)) {
    throw new NativeApiError("workspace_path_invalid", `${label} contains control characters.`, 400);
  }
  if (raw.includes("\\")) {
    throw new NativeApiError("workspace_path_invalid", `${label} must use forward slashes.`, 400);
  }
  if (raw.startsWith("/") || raw.endsWith("/")) {
    throw new NativeApiError("workspace_path_invalid", `${label} must be a relative file path.`, 400);
  }
  const segments = raw.split("/");
  if (segments.length > MAX_SEGMENTS) {
    throw new NativeApiError("workspace_path_invalid", `${label} has too many segments.`, 400);
  }
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new NativeApiError("workspace_path_invalid", `${label} contains an invalid segment.`, 400);
    }
    if (segment.startsWith(".upload-") && segment.endsWith(".tmp")) {
      throw new NativeApiError("workspace_path_invalid", `${label} uses a reserved temp name.`, 400);
    }
  }
  return segments.join("/");
}

/** Sanitize a filename for Content-Disposition headers. */
export function safeDownloadFilename(path: string): string {
  const base = path.split("/").pop() ?? "download";
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "");
  return cleaned.slice(0, 120) || "download";
}
