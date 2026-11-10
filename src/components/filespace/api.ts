"use client";

const CSRF_HEADERS = { "x-requested-with": "ChatInterface" } as const;

export class FilespaceApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "FilespaceApiError";
    this.status = status;
  }
}

async function parseError(response: Response): Promise<never> {
  const payload = (await response.json().catch(() => null)) as { error?: string } | null;
  throw new FilespaceApiError(
    payload?.error ?? `Request failed (${response.status}).`,
    response.status,
  );
}

export async function fsJson<T>(
  path: string,
  init: RequestInit & { json?: unknown } = {},
): Promise<T> {
  const method = init.method ?? (init.json !== undefined ? "POST" : "GET");
  const headers = new Headers(init.headers);
  if (init.json !== undefined) {
    headers.set("Content-Type", "application/json");
  }
  if (method !== "GET" && method !== "HEAD") {
    headers.set("x-requested-with", CSRF_HEADERS["x-requested-with"]);
  }

  const response = await fetch(path, {
    ...init,
    method,
    headers,
    cache: "no-store",
    body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
  });

  if (!response.ok) return parseError(response);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function fsUpload<T>(input: {
  path: string;
  body: Blob;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number) => void;
}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", input.path);
    xhr.responseType = "json";
    xhr.setRequestHeader("x-requested-with", CSRF_HEADERS["x-requested-with"]);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    for (const [key, value] of Object.entries(input.headers ?? {})) {
      if (value) xhr.setRequestHeader(key, value);
    }

    const abort = () => xhr.abort();
    input.signal?.addEventListener("abort", abort, { once: true });

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) input.onProgress?.(event.loaded, event.total);
    };

    xhr.onload = () => {
      input.signal?.removeEventListener("abort", abort);
      const payload = (xhr.response ?? {}) as { error?: string };
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(payload as T);
      } else {
        reject(new FilespaceApiError(payload.error ?? `Upload failed (${xhr.status}).`, xhr.status));
      }
    };
    xhr.onerror = () => {
      input.signal?.removeEventListener("abort", abort);
      reject(new FilespaceApiError("Network error while uploading.", 0));
    };
    xhr.onabort = () => {
      input.signal?.removeEventListener("abort", abort);
      reject(new FilespaceApiError("Upload cancelled.", 0));
    };

    xhr.send(input.body);
  });
}

export async function fsDownloadStream(path: string, signal?: AbortSignal): Promise<Response> {
  const response = await fetch(path, { cache: "no-store", signal });
  if (!response.ok) return parseError(response);
  return response;
}

/** Strip path separators and control characters from a decrypted name before
 *  using it as a download filename or a zip entry path. Members are trusted to
 *  encrypt their own metadata, but a malicious member must not be able to
 *  write outside the destination folder when another member unzips a share. */
export function safeFileName(name: string, fallback = "file"): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 180);
  return cleaned || fallback;
}

export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function formatRelativeTime(value: string): string {
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) return "";
  const diff = Date.now() - timestamp;
  const seconds = Math.round(diff / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(value).toLocaleDateString();
}

export function formatDateTime(value: string): string {
  return new Date(value).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function initials(name: string): string {
  const parts = name.replace(/[^a-zA-Z0-9 _.-]/g, "").split(/[\s_.-]+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}
