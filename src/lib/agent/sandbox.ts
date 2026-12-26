/**
 * Docker Sandbox lifecycle management and HTTP API client.
 *
 * The orchestrator communicates with a sandbox container via HTTP.
 * For Phase 1 we target a single shared container with session-scoped
 * workspace directories.  The container is started on-demand and can be
 * reused for multiple sessions.
 */

import { env } from "@/lib/env";

const SANDBOX_BASE_URL =
  process.env.AGENT_SANDBOX_URL ?? "http://127.0.0.1:8080";

const DEFAULT_TIMEOUT = 30_000;

// Client-side cap on a single sandbox HTTP response body. Guards against
// arbitrarily large `file_read`/`generic_read` payloads (or a misbehaving sandbox)
// that would blow up app-process memory / model context. The sandbox side is
// not capped, so we enforce it here before buffering and defensively after.
const MAX_SANDBOX_RESPONSE_BYTES = 50 * 1024 * 1024;

// Shared bearer token for the sandbox API (SANDBOX_AUTH_TOKEN). When unset the
// sandbox may be running unauthenticated in local dev; production sends it on
// every call so the sandbox's fail-closed auth gate passes.
const SANDBOX_AUTH_HEADER: Record<string, string> =
  env.SANDBOX_AUTH_TOKEN
    ? { Authorization: `Bearer ${env.SANDBOX_AUTH_TOKEN}` }
    : {};

// ── Low-level helpers ────────────────────────────────────────────────────────

async function sandboxFetch<T = unknown>(
  path: string,
  init?: RequestInit & { timeout?: number; signal?: AbortSignal }
): Promise<T> {
  const url = `${SANDBOX_BASE_URL}${path}`;
  const controller = new AbortController();
  const timeoutMs = init?.timeout ?? DEFAULT_TIMEOUT;
  // External signal (e.g. the agent's run AbortSignal). When the agent is
  // stopped, propagate the abort to the in-flight sandbox HTTP call so a
  // long-running tool (python/shell/web_download) is cancelled promptly
  // instead of running to its timeout (B.3).
  const externalSignal = init?.signal ?? init?.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        ...SANDBOX_AUTH_HEADER,
        ...(init?.headers ?? {}),
      },
    });
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);

    // Reject oversized responses up front via Content-Length (when present) so
    // we never buffer a giant body that the sandbox isn't itself capping.
    const contentLengthHeader = res.headers.get("content-length");
    if (contentLengthHeader) {
      const contentLength = Number(contentLengthHeader);
      if (
        Number.isFinite(contentLength) &&
        contentLength > MAX_SANDBOX_RESPONSE_BYTES
      ) {
        throw new SandboxError(
          `sandbox response from ${path} exceeds the ${MAX_SANDBOX_RESPONSE_BYTES}-byte cap (Content-Length: ${contentLengthHeader})`,
          502,
        );
      }
    }

    // Always read the raw body so the real failure cause (an HTML 500 crash
    // page, a reverse-proxy error envelope, an empty body, a partial HTML
    // document) is surfaced to the model and operator instead of being
    // discarded behind an opaque "non-JSON response" literal. This is the
    // shared path for every sandbox tool, so every tool benefits.
    let rawText = await res.text();

    // Defensive cap: if the buffered body still exceeds the cap (e.g.
    // Content-Length was absent or the server lied), truncate so we never feed
    // more than the cap into parsing / the model feed.
    const truncated = rawText.length > MAX_SANDBOX_RESPONSE_BYTES;
    if (truncated) {
      rawText = rawText.slice(0, MAX_SANDBOX_RESPONSE_BYTES);
    }

    let body: Record<string, unknown>;
    if (rawText.trim().length > 0) {
      try {
        body = JSON.parse(rawText) as Record<string, unknown>;
      } catch (parseErr) {
        const snippet = rawText.replace(/\s+/g, " ").trim().slice(0, 800);
        if (!res.ok) {
          throw new SandboxError(
            `sandbox ${res.status} (non-JSON response): ${snippet}`,
            res.status,
          );
        }
        throw new SandboxError(
          `Failed to parse sandbox response from ${path}: ${parseErr instanceof Error ? parseErr.message : String(parseErr)} — body: ${snippet}`,
          502,
        );
      }
    } else {
      // Empty body: still treat as an error when the status is not OK so the
      // caller sees a clear, actionable message.
      if (!res.ok) {
        throw new SandboxError(`sandbox ${res.status} (empty response)`, res.status);
      }
      body = {} as Record<string, unknown>;
    }

    if (!res.ok) {
      const msg =
        (body as { error?: string }).error ?? `sandbox ${res.status}`;
      throw new SandboxError(msg, res.status);
    }

    if (truncated && typeof body === "object" && body !== null && !Array.isArray(body)) {
      (body as Record<string, unknown>)["truncated"] = true;
    }

    return body as T;
  } catch (err) {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
    throw err;
  }
}

export class SandboxError extends Error {
  statusCode?: number;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "SandboxError";
    this.statusCode = statusCode;
  }
}

// ── Session workspace management ─────────────────────────────────────────────

export type SandboxExecPythonResult = {
  stdout: string;
  stderr: string;
  images: string[];
  error: string | null;
  execution_time_ms: number;
};

export type SandboxExecShellResult = {
  stdout: string;
  stderr: string;
  exit_code: number;
  error: string | null;
  duration_ms: number;
};

export type SandboxFileEntry = {
  name: string;
  path: string;
  is_directory: boolean;
  size: number;
  mime_type: string | null;
  modified_at: string;
};

/**
 * Ensure the sandbox container is reachable.
 */
export async function sandboxHealthCheck(timeoutMs = 5_000): Promise<boolean> {
  try {
    const res = (await sandboxFetch("/health", { timeout: timeoutMs })) as {
      status: string;
    };
    return res.status === "ok" || res.status === "degraded";
  } catch {
    return false;
  }
}

/**
 * Create the session workspace directories inside the sandbox container.
 */
export async function sandboxCreateWorkspace(
  sessionId: string
): Promise<{ path: string }> {
  // The container automatically creates directories on first access,
  // but we explicitly touch the upload / output / temp dirs so the
  // explorer doesn't show an empty workspace.
  await sandboxExecShell(sessionId, "mkdir -p upload output temp", "/");
  return { path: `/workspace/${sessionId}` };
}

/**
 * Execute Python code inside the sandbox (persistent per sessionId).
 */
export async function sandboxExecPython(
  sessionId: string,
  code: string,
  timeout = 60,
  signal?: AbortSignal,
): Promise<SandboxExecPythonResult> {
  const res = await sandboxFetch<SandboxExecPythonResult>("/exec/python", {
    method: "POST",
    body: JSON.stringify({ code, session_id: sessionId, timeout }),
    timeout: (timeout + 5) * 1000,
    signal,
  });
  return res;
}

/**
 * Execute Python code with real-time streaming of stdout/stderr. The
 * `onChunk` callback fires for each line of output as it is produced, so
 * long-running commands show progress in the UI instead of only after
 * completion. Returns the final result record.
 */
export async function sandboxExecPythonStream(
  sessionId: string,
  code: string,
  timeout: number,
  onChunk: (stream: "stdout" | "stderr", text: string) => void
): Promise<SandboxExecPythonResult> {
  const url = `${SANDBOX_BASE_URL}/exec/python/stream`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), (timeout + 10) * 1000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...SANDBOX_AUTH_HEADER },
      body: JSON.stringify({ code, session_id: sessionId, timeout }),
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      // Capture the stream endpoint's error body so the real failure (HTML
      // 500 crash page, proxy error, empty body) is surfaced instead of
      // discarded behind the silent non-streaming fallback below.
      let streamErr: string | undefined;
      if (!res.ok) {
        try {
          streamErr = (await res.text()).replace(/\s+/g, " ").trim().slice(0, 800);
        } catch {
          streamErr = undefined;
        }
      }
      // Fall back to non-streaming execution on any error. The non-stream
      // route returns a structured {error} body, so its message carries the
      // REAL traceback — far more useful than the stream route's generic
      // HTML 500 page. Prefer that and annotate with the stream status.
      try {
        const r = await sandboxExecPython(sessionId, code, timeout);
        if (r.stdout) onChunk("stdout", r.stdout);
        if (r.stderr) onChunk("stderr", r.stderr);
        return r;
      } catch (fbErr) {
        const fbMsg = fbErr instanceof Error ? fbErr.message : String(fbErr);
        const isHtml = /<html|<!doctype|internal server error/i.test(streamErr ?? "");
        if (fbMsg) {
          throw new SandboxError(
            isHtml
              ? `python exec failed (stream ${res.status} HTML error): ${fbMsg}`
              : `python exec failed: ${fbMsg}${streamErr ? ` (stream ${res.status}: ${streamErr})` : ""}`,
            res.status,
          );
        }
        throw new SandboxError(
          `sandbox stream ${res.status}: ${streamErr || "(empty body)"}`,
          res.status,
        );
      }
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let result: SandboxExecPythonResult | null = null;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (!line.trim()) continue;
          let evt: { t?: string; s?: string; data?: SandboxExecPythonResult };
          try {
            evt = JSON.parse(line);
          } catch {
            continue;
          }
          if (evt.t === "stdout" && typeof evt.s === "string") {
            onChunk("stdout", evt.s);
          } else if (evt.t === "stderr" && typeof evt.s === "string") {
            onChunk("stderr", evt.s);
          } else if (evt.t === "result" && evt.data) {
            result = evt.data;
          }
        }
      }
      if (result) return result;
      // No result record arrived — fall back.
      return await sandboxExecPython(sessionId, code, timeout);
    } finally {
      await reader.cancel().catch(() => {});
    }
  } catch (err) {
    // Abort due to our own timeout: surface a clean timeout error.
    if ((err as Error).name === "AbortError") {
      return {
        stdout: "",
        stderr: "",
        images: [],
        error: `Execution timed out after ${timeout}s`,
        execution_time_ms: timeout * 1000,
      };
    }
    // Network/sandbox error — fall back to non-streaming path which has its
    // own graceful-unavailable handling.
    try {
      const r = await sandboxExecPython(sessionId, code, timeout);
      if (r.stdout) onChunk("stdout", r.stdout);
      if (r.stderr) onChunk("stderr", r.stderr);
      return r;
    } catch {
      throw err;
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Execute a shell command inside the sandbox.
 */
export async function sandboxExecShell(
  sessionId: string,
  command: string,
  workingDir = "/",
  timeout = 30,
  signal?: AbortSignal,
): Promise<SandboxExecShellResult> {
  const res = await sandboxFetch<SandboxExecShellResult>("/exec/shell", {
    method: "POST",
    body: JSON.stringify({
      command,
      session_id: sessionId,
      working_dir: workingDir,
      timeout,
    }),
    timeout: (timeout + 5) * 1000,
    signal,
  });
  return res;
}

export type SandboxShellSessionResult = {
  stdout: string;
  stderr: string;
  exit_code: number;
  error: string | null;
  duration_ms: number;
  /** Workspace-relative cwd after the command ("/" for the workspace root). */
  cwd?: string;
  /** Number of persisted environment variables in the session. */
  env_keys?: number;
  session_started_at?: string;
  /** False when the call timed out and state was not captured. */
  persisted?: boolean;
  closed?: boolean;
  reset?: boolean;
};

/**
 * Run a command in a persistent per-session shell. Working directory and
 * exported environment variables (cd / export / source venv activation) are
 * remembered across calls. State is stored on disk and expires after an idle
 * TTL — no resident process. Pass `close: true` to discard the session, or
 * `reset: true` to start from a clean shell.
 */
export async function sandboxShellSession(
  sessionId: string,
  params: {
    command?: string;
    reset?: boolean;
    close?: boolean;
    timeout?: number;
  },
  signal?: AbortSignal,
): Promise<SandboxShellSessionResult> {
  const timeout = params.timeout ?? 30;
  const res = await sandboxFetch<SandboxShellSessionResult>("/shell/session", {
    method: "POST",
    body: JSON.stringify({
      session_id: sessionId,
      command: params.command ?? "",
      reset: params.reset ?? false,
      close: params.close ?? false,
      timeout,
    }),
    timeout: (timeout + 10) * 1000,
    signal,
  });
  return res;
}

// ── File operations ──────────────────────────────────────────────────────────

export async function sandboxFileRead(
  sessionId: string,
  filePath: string,
  encoding: "utf8" | "base64" = "utf8"
): Promise<{ content: string; size: number; modified_at: string }> {
  const res = (await sandboxFetch("/file/read", {
    method: "POST",
    body: JSON.stringify({ path: filePath, encoding, session_id: sessionId }),
    timeout: encoding === "base64" ? 120_000 : DEFAULT_TIMEOUT,
  })) as {
    content: string;
    size: number;
    modified_at: string;
  };
  return res;
}

export async function sandboxFileWrite(
  sessionId: string,
  filePath: string,
  content: string,
  encoding: "utf8" | "base64" = "utf8"
): Promise<{ path: string; size: number }> {
  const res = (await sandboxFetch("/file/write", {
    method: "POST",
    body: JSON.stringify({
      path: filePath,
      content,
      encoding,
      session_id: sessionId,
    }),
  })) as { path: string; size: number };
  return res;
}

export async function sandboxFileList(
  sessionId: string,
  dirPath = "/"
): Promise<SandboxFileEntry[]> {
  const res = (await sandboxFetch("/file/list", {
    method: "POST",
    body: JSON.stringify({ path: dirPath, session_id: sessionId }),
  })) as { files: SandboxFileEntry[] };
  return res.files ?? [];
}

export async function sandboxFileDelete(
  sessionId: string,
  filePath: string
): Promise<void> {
  await sandboxFetch("/file/delete", {
    method: "POST",
    body: JSON.stringify({ path: filePath, session_id: sessionId }),
  });
}

export async function sandboxFileMove(
  sessionId: string,
  source: string,
  destination: string
): Promise<{ source: string; destination: string }> {
  const res = (await sandboxFetch("/file/move", {
    method: "POST",
    body: JSON.stringify({ source, destination, session_id: sessionId }),
  })) as { source: string; destination: string };
  return res;
}

export async function sandboxFileInfo(
  sessionId: string,
  filePath: string
): Promise<{ name: string; path: string; size: number; mime_type: string | null; modified_at: string; is_directory: boolean }> {
  const res = (await sandboxFetch("/file/info", {
    method: "POST",
    body: JSON.stringify({ path: filePath, session_id: sessionId }),
  })) as { name: string; path: string; size: number; mime_type: string | null; modified_at: string; is_directory: boolean };
  return res;
}

export type SandboxFileEdit = {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
  expected_replacements?: number;
};

export type SandboxFileEditResult = {
  path: string;
  size: number;
  replacements: number;
  unchanged?: boolean;
};

/**
 * Edit a workspace file by exact string replacement. Either pass a single
 * old_string/new_string pair, or an `edits` array applied atomically
 * (all-or-nothing). Preserves line endings.
 */
export async function sandboxFileEdit(
  sessionId: string,
  params: {
    path: string;
    old_string?: string;
    new_string?: string;
    replace_all?: boolean;
    expected_replacements?: number;
    edits?: SandboxFileEdit[];
  }
): Promise<SandboxFileEditResult> {
  const res = (await sandboxFetch("/file/edit", {
    method: "POST",
    body: JSON.stringify({ session_id: sessionId, ...params }),
    timeout: 60_000,
  })) as SandboxFileEditResult;
  return res;
}

export type SandboxSearchMatch = {
  path: string;
  line: number;
  column: number;
  text: string;
  context_before?: string[];
  context_after?: string[];
};

export type SandboxFileSearchResult = {
  matches: SandboxSearchMatch[];
  count: number;
  truncated: boolean;
  files_searched: number;
  files_skipped_binary?: number;
  files_skipped_large?: number;
  root?: string;
};

/**
 * Search file contents recursively in the workspace (or the read-only
 * /app/skills tree) with a regex (or literal `fixed_string`).
 */
export async function sandboxFileSearch(
  sessionId: string,
  params: {
    pattern: string;
    path?: string;
    glob?: string;
    ignore_case?: boolean;
    fixed_string?: boolean;
    context?: number;
    max_results?: number;
  }
): Promise<SandboxFileSearchResult> {
  const res = (await sandboxFetch("/file/search", {
    method: "POST",
    body: JSON.stringify({ session_id: sessionId, ...params }),
    timeout: 120_000,
  })) as SandboxFileSearchResult;
  return res;
}

// ── Conversions ──────────────────────────────────────────────────────────────

export type SandboxWebRenderResult = {
  url: string;
  final_url: string;
  title: string;
  content_type: string;
  html: string;
  size: number;
};

export type SandboxCookie = {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  http_only?: boolean;
  secure?: boolean;
};

/**
 * Render a URL with headless Chromium (Playwright) so that JavaScript-heavy
 * SPAs build their DOM before capture. Supports an optional cookie jar for
 * authenticated browsing of user-specified sites.
 */
export async function sandboxWebRender(
  sessionId: string,
  url: string,
  options?: {
    cookies?: SandboxCookie[];
    waitFor?: string;
    timeout?: number;
  }
): Promise<SandboxWebRenderResult> {
  const res = (await sandboxFetch("/web/render", {
    method: "POST",
    body: JSON.stringify({
      url,
      session_id: sessionId,
      cookies: options?.cookies ?? [],
      wait_for: options?.waitFor ?? "",
      timeout: options?.timeout ?? 35,
    }),
    timeout: (options?.timeout ?? 35) * 1000 + 10_000,
  })) as SandboxWebRenderResult;
  return res;
}

// ── Conversions (continued) ─────────────────────────────────────────────────

export type SandboxDocumentReadResult = {
  path: string;
  format: string;
  converter: string;
  content: string;
  content_length: number;
  offset: number;
  next_offset: number;
  has_more: boolean;
  max_chars: number;
  detected_from: string;
  metadata: Record<string, unknown>;
  warnings: string[];
};

export type SandboxDocumentReadOptions = {
  format?: string;
  offset?: number;
  maxChars?: number;
  pages?: string;
  sheets?: string[];
  includeImages?: boolean;
  pdfTableStrategy?: string;
};

export async function sandboxDocumentRead(
  sessionId: string,
  filePath: string,
  options?: SandboxDocumentReadOptions
): Promise<SandboxDocumentReadResult> {
  const res = (await sandboxFetch("/document/read", {
    method: "POST",
    body: JSON.stringify({
      path: filePath,
      session_id: sessionId,
      format: options?.format ?? "auto",
      offset: options?.offset ?? 0,
      max_chars: options?.maxChars,
      pages: options?.pages ?? "",
      sheets: options?.sheets ?? [],
      include_images: options?.includeImages !== false,
      pdf_table_strategy: options?.pdfTableStrategy ?? "lines",
    }),
    timeout: 300_000,
  })) as SandboxDocumentReadResult;
  return res;
}

export type SandboxDocxTemplateFillResult = {
  output_path: string;
  size: number;
  sections_added: number;
  section_names: string[];
  images_inserted: number;
  cover_preserved: boolean;
  cover_replacements_applied: number;
  summary: string;
};

export async function sandboxDocxTemplateFill(
  sessionId: string,
  templatePath: string,
  outputPath: string,
  sections: Array<{
    heading?: string;
    heading_level?: number;
    content?: string;
    images?: Array<{ path: string; caption?: string; width?: number }>;
  }>,
  options?: {
    keepCoverPage?: boolean;
    coverReplacements?: Record<string, string>;
    includeToc?: boolean;
  }
): Promise<SandboxDocxTemplateFillResult> {
  const res = (await sandboxFetch("/docx/template-fill", {
    method: "POST",
    body: JSON.stringify({
      template_path: templatePath,
      output_path: outputPath,
      sections,
      session_id: sessionId,
      keep_cover_page: options?.keepCoverPage ?? true,
      cover_replacements: options?.coverReplacements ?? {},
      include_toc: options?.includeToc ?? false,
    }),
    timeout: 120_000,
  })) as SandboxDocxTemplateFillResult;
  return res;
}

export interface PdfAuditIssue {
  page: number;
  code: string;
  severity: "error" | "warn" | "info" | string;
  detail: string;
}

/** Per-page measurements from the deterministic audit. `text_bottom` and
 *  `fill` are fractions of the page height/area with running headers and
 *  footers excluded, so they describe the real content area. */
export interface PdfPageGeometry {
  page: number;
  chars: number;
  fill: number;
  text_bottom: number;
  images: number;
  /** [left column bottom, right column bottom] in points, for genuine two-column pages. */
  columns?: [number, number] | null;
  footer_top?: number | null;
  page_height?: number;
  /** [top, bottom, width] in points for large boxed elements. */
  boxes?: number[][];
  /** Gap in points between the content above the lowest box and its top. */
  gap_to_box?: number | null;
  /** Gap in points between the last content line and the running footer. */
  gap_to_footer?: number | null;
}

export interface PdfAudit {
  /** True when there are no `error`-severity issues; warnings/notes do not fail. */
  ok: boolean;
  counts?: { error: number; warn: number; info: number };
  /** Optional on purpose: an incomplete audit must be detected, not rendered as OK. */
  pages?: number;
  page_size?: number[];
  issues?: PdfAuditIssue[];
  /** [page, chars, fillFraction, bottomFraction, images] */
  stats?: number[][];
  /** One entry per audited page; present even when the page has no issues. */
  geometry?: PdfPageGeometry[];
  previews?: Array<{ page: number; path: string; width?: number; height?: number; dpi?: number }>;
  audited?: number;
  note?: string;
  error?: string;
}

export async function sandboxConvertHtmlToPdf(
  sessionId: string,
  inputPath: string,
  outputPath: string,
  options?: Record<string, unknown>
): Promise<{
  output_path: string;
  size: number;
  audit?: PdfAudit;
  pagedjs?: { requested: boolean; local_asset: boolean | null; rendered: boolean };
  metadata_applied?: boolean;
  metadata_note?: string;
}> {
  const res = (await sandboxFetch("/convert/html-to-pdf", {
    method: "POST",
    body: JSON.stringify({
      input_path: inputPath,
      output_path: outputPath,
      options: options ?? {},
      session_id: sessionId,
    }),
    timeout: 130_000,
  })) as { output_path: string; size: number; audit?: PdfAudit };
  return res;
}

export async function sandboxInspectPdf(
  sessionId: string,
  inputPath: string,
  options?: { pages?: string; render?: boolean; dpi?: number }
): Promise<{ output_path: string; audit: PdfAudit }> {
  const res = (await sandboxFetch("/inspect/pdf", {
    method: "POST",
    body: JSON.stringify({
      input_path: inputPath,
      session_id: sessionId,
      pages: options?.pages ?? "",
      render: options?.render ?? false,
      dpi: options?.dpi ?? 100,
    }),
    timeout: 180_000,
  })) as { output_path: string; audit: PdfAudit };
  return res;
}

export async function sandboxConvertDocxToPdf(
  sessionId: string,
  inputPath: string,
  outputPath: string
): Promise<{ output_path: string; size: number }> {
  const res = (await sandboxFetch("/convert/docx-to-pdf", {
    method: "POST",
    body: JSON.stringify({
      input_path: inputPath,
      output_path: outputPath,
      session_id: sessionId,
    }),
    timeout: 130_000,
  })) as { output_path: string; size: number };
  return res;
}

export async function sandboxDocxBuild(
  sessionId: string,
  outputPath: string,
  programCs?: string
): Promise<{ output_path: string; size: number; stdout: string }> {
  const res = (await sandboxFetch("/docx/build", {
    method: "POST",
    body: JSON.stringify({
      output_path: outputPath,
      program_cs: programCs,
      session_id: sessionId,
    }),
    timeout: 310_000,
  })) as { output_path: string; size: number; stdout: string };
  return res;
}

// ── PPTX / PPTD skill ────────────────────────────────────────────────────────

export type SandboxPptxRunResult = {
  action: string;
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
  output_path?: string;
  size?: number;
  output_dir?: string;
  images?: string[];
  /** Set when the run hit the timeout wall instead of finishing. */
  timed_out?: boolean;
  /** Human-readable error summary (present on timeouts and setup failures). */
  error?: string;
  /** Non-mutating checks run before kimi_pptd (path resolution + font match). */
  preflight?: {
    project_dir?: string;
    checked_files?: number;
    requested_fonts?: string[];
    renderer_fonts?: number;
    path_warnings?: string[];
    missing_assets?: string[];
    font_warnings?: string[];
    error?: string;
  };
};

/**
 * Run a kimi_pptd subcommand (the PPTD skill's runtime binary) on a workspace
 * file. Actions: `check` (validate a .pptd), `convert` (.pptd <-> .pptx, auto
 * detected by extension), `screenshot` (render .pptx/.pptd pages to PNGs).
 */
export async function sandboxPptxRun(
  sessionId: string,
  action: "check" | "convert" | "screenshot",
  params: { input_path: string; output_path?: string; pages?: string }
): Promise<SandboxPptxRunResult> {
  const res = (await sandboxFetch("/pptx/run", {
    method: "POST",
    body: JSON.stringify({
      action,
      session_id: sessionId,
      input_path: params.input_path,
      output_path: params.output_path ?? "",
      pages: params.pages ?? "",
    }),
    timeout: 310_000,
  })) as SandboxPptxRunResult;
  return res;
}

/**
 * Streaming variant of `sandboxPptxRun`. Forwards stdout/stderr lines as they
 * happen via `onChunk` (mirroring `sandboxExecPythonStream`), then resolves to
 * the final structured result — which carries the full stdout/stderr even on a
 * non-zero exit code (the sandbox route returns a structured result, not an
 * HTTP error, for failed runs so the logs are never lost).
 */
export async function sandboxPptxRunStream(
  sessionId: string,
  action: "check" | "convert" | "screenshot",
  params: { input_path: string; output_path?: string; pages?: string },
  onChunk: (stream: "stdout" | "stderr", text: string) => void
): Promise<SandboxPptxRunResult> {
  const url = `${SANDBOX_BASE_URL}/pptx/run/stream`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 330_000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...SANDBOX_AUTH_HEADER },
      body: JSON.stringify({
        action,
        session_id: sessionId,
        input_path: params.input_path,
        output_path: params.output_path ?? "",
        pages: params.pages ?? "",
      }),
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      // Capture the stream endpoint's error body so the real failure (HTML
      // 500 crash page, proxy error, empty body) is surfaced instead of
      // discarded behind the silent non-streaming fallback below.
      let streamErr: string | undefined;
      if (!res.ok) {
        try {
          streamErr = (await res.text()).replace(/\s+/g, " ").trim().slice(0, 800);
        } catch {
          streamErr = undefined;
        }
      }
      // Fall back to the non-streaming endpoint on any error, forwarding its
      // captured output as a single chunk so nothing is lost. The non-stream
      // route catches its own exceptions and returns a structured {error} body,
      // so its error message carries the REAL kimi_pptd traceback — which is
      // far more useful than the stream route's generic HTML 500 page. Prefer
      // that message and annotate it with the stream status when both failed.
      try {
        const r = await sandboxPptxRun(sessionId, action, params);
        if (r.stdout) onChunk("stdout", r.stdout);
        if (r.stderr) onChunk("stderr", r.stderr);
        return r;
      } catch (fbErr) {
        const fbMsg = fbErr instanceof Error ? fbErr.message : String(fbErr);
        const isHtml = /<html|<!doctype|internal server error/i.test(streamErr ?? "");
        if (fbMsg) {
          throw new SandboxError(
            isHtml
              ? `pptx ${action} failed (stream ${res.status} HTML error): ${fbMsg}`
              : `pptx ${action} failed: ${fbMsg}${streamErr ? ` (stream ${res.status}: ${streamErr})` : ""}`,
            res.status,
          );
        }
        throw new SandboxError(
          `sandbox stream ${res.status}: ${streamErr || "(empty body)"}`,
          res.status,
        );
      }
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let result: SandboxPptxRunResult | null = null;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (!line.trim()) continue;
          let evt: { t?: string; s?: string; data?: SandboxPptxRunResult; error?: string };
          try {
            evt = JSON.parse(line);
          } catch {
            continue;
          }
          if (evt.t === "stdout" && typeof evt.s === "string") {
            onChunk("stdout", evt.s);
          } else if (evt.t === "stderr" && typeof evt.s === "string") {
            onChunk("stderr", evt.s);
          } else if (evt.t === "result") {
            result = evt.data ?? null;
          }
        }
      }
      if (result) return result;
      // No result record arrived — fall back.
      return await sandboxPptxRun(sessionId, action, params);
    } finally {
      await reader.cancel().catch(() => {});
    }
  } catch (err) {
    if ((err as Error).name === "AbortError") {
      return {
        action,
        exit_code: -1,
        stdout: "",
        stderr: "",
        duration_ms: 330_000,
        error: "pptx action timed out",
      };
    }
    try {
      const r = await sandboxPptxRun(sessionId, action, params);
      if (r.stdout) onChunk("stdout", r.stdout);
      if (r.stderr) onChunk("stderr", r.stderr);
      return r;
    } catch {
      throw err;
    }
  } finally {
    clearTimeout(timer);
  }
}

// ── Audio / Video (faster-whisper + ffmpeg) ──────────────────────────────────

export type WhisperStatus = {
  active?: boolean;
  ready?: boolean;
  state?: "preparing" | "ready" | "deactivated" | "unknown" | string;
  message?: string;
  errors?: string[];
  engine?: string;
  device?: string;
  compute_type?: string;
  default_model?: string;
  models_loaded?: string[];
  valid_models?: string[];
  port?: number;
};

export type WhisperSegment = {
  start: number;
  end: number;
  text: string;
};

export type AudioTranscribeResult = {
  model: string;
  language: string;
  language_probability: number;
  duration: number;
  segment_count: number;
  segments_truncated?: boolean;
  segments: WhisperSegment[];
  text: string;
  transcribe_seconds: number;
  realtime_factor?: number | null;
  duration_ms?: number;
  error?: string;
};

export type VideoPrepareResult = {
  input_path: string;
  duration: number;
  fps_requested: number;
  fps_effective: number;
  even_sample: boolean;
  frame_count: number;
  frame_paths: string[];
  frame_timestamps: number[];
  transcribe_audio: boolean;
  has_audio: boolean;
  transcript: AudioTranscribeResult | { error: string; segments: WhisperSegment[]; text: string } | null;
  duration_ms: number;
};

/**
 * Probe the sandbox whisper engine. Cheap (reads a status file + one localhost
 * health check). Used to decide whether audio_analyze / video_analyze are
 * advertised to the agent, so it must never throw.
 */
export async function sandboxWhisperStatus(): Promise<WhisperStatus> {
  try {
    return (await sandboxFetch<WhisperStatus>("/whisper/status", { method: "GET", timeout: 6_000 })) as WhisperStatus;
  } catch {
    return { active: false, ready: false, state: "unknown", message: "Sandbox /whisper/status unreachable." };
  }
}

/**
 * Transcribe a workspace audio or video file with faster-whisper.
 * `model` (tiny|base|small|medium|large-v3|large-v2) defaults to the engine's
 * pre-loaded default; `language="auto"` lets Whisper detect it.
 */
export async function sandboxAudioTranscribe(
  sessionId: string,
  inputPath: string,
  options?: {
    model?: string;
    language?: string;
    beamSize?: number;
    vadFilter?: boolean;
    wordTimestamps?: boolean;
  },
): Promise<AudioTranscribeResult> {
  const res = (await sandboxFetch("/audio/transcribe", {
    method: "POST",
    body: JSON.stringify({
      session_id: sessionId,
      input_path: inputPath,
      model: options?.model ?? "",
      language: options?.language ?? "auto",
      beam_size: options?.beamSize ?? -1,
      vad_filter: options?.vadFilter === undefined ? -1 : (options.vadFilter ? 1 : 0),
      word_timestamps: options?.wordTimestamps ?? false,
    }),
    timeout: 620_000,
  })) as AudioTranscribeResult;
  return res;
}

/**
 * Probe + demux a video for the video_analyze tool: extracts evenly-sampled
 * frames (ffmpeg) + transcribes the audio track (whisper), returning the frame
 * workspace paths + timestamps and the per-segment transcript. The orchestrator
 * then batches the frames into vision calls itself (it holds the provider keys).
 */
export async function sandboxVideoPrepare(
  sessionId: string,
  inputPath: string,
  options?: {
    fps?: number;
    maxFrames?: number;
    transcribeAudio?: boolean;
    includeFullAudio?: boolean;
    language?: string;
    model?: string;
    beamSize?: number;
    vadFilter?: boolean;
  },
): Promise<VideoPrepareResult> {
  const res = (await sandboxFetch("/video/prepare", {
    method: "POST",
    body: JSON.stringify({
      session_id: sessionId,
      input_path: inputPath,
      fps: options?.fps ?? 1.0,
      max_frames: options?.maxFrames ?? 0,
      transcribe_audio: options?.transcribeAudio ?? true,
      include_full_audio: options?.includeFullAudio ?? true,
      language: options?.language ?? "auto",
      model: options?.model ?? "",
      beam_size: options?.beamSize ?? -1,
      vad_filter: options?.vadFilter === undefined ? -1 : (options.vadFilter ? 1 : 0),
    }),
    timeout: 620_000,
  })) as VideoPrepareResult;
  return res;
}

// Whisper status is queried before every orchestrator run to build the tool list.
// Cache it briefly so a single user turn doesn't hammer the sandbox.
const WHISPER_STATUS_TTL_MS = 15_000;
let _whisperStatusCache: WhisperStatus | null = null;
let _whisperStatusTs = 0;

/**
 * Cached, fault-tolerant whisper status. Honors `env.AGENT_AUDIO_ENABLED` (when
 * the feature is globally disabled, returns deactivated immediately without a
 * network probe).
 */
export async function getWhisperStatus(force = false): Promise<WhisperStatus> {
  if (!env.AGENT_AUDIO_ENABLED) {
    return { active: false, ready: false, state: "deactivated", message: "Audio is disabled (AGENT_AUDIO_ENABLED=false)." };
  }
  const now = Date.now();
  if (!force && _whisperStatusCache && now - _whisperStatusTs < WHISPER_STATUS_TTL_MS) {
    return _whisperStatusCache;
  }
  const status = await sandboxWhisperStatus();
  _whisperStatusCache = status;
  _whisperStatusTs = now;
  return status;
}

export type OcrTask = "ocr" | "spotting";

/**
 * OCR engine status as reported by the sandbox `/ocr/status` route.
 * - `active`/`ready`: the PP-OCRv6 pipeline is loaded AND the local OCR
 *   server is responding on /health.
 * - `state`: preparing | ready | deactivated | unknown.
 * - `model`/`errors`: human-readable reason (used to build the deactivated
 *   banner the agent sees in the tool description).
 */
export type OcrStatus = {
  active?: boolean;
  ready?: boolean;
  state?: "preparing" | "ready" | "deactivated" | "unknown" | string;
  message?: string;
  errors?: string[];
  engine?: string;
  models?: { det?: boolean; rec?: boolean };
  port?: number;
  device?: string;
};

export type SandboxOcrResult = {
  task: string;
  page_count: number;
  pages: Array<{ page: number; text: string; ok: boolean; error?: string }>;
  combined: string;
  duration_ms: number;
};

/**
 * Probe the sandbox OCR engine. Cheap (reads a status file + one localhost
 * health check). Used to decide whether the OCR tool is advertised to the
 * agent at all, so it must never throw — a missing/unreachable sandbox simply
 * reports deactivated.
 */
export async function sandboxOcrStatus(): Promise<OcrStatus> {
  try {
    return (await sandboxFetch<OcrStatus>("/ocr/status", { method: "GET", timeout: 6_000 })) as OcrStatus;
  } catch {
    return { active: false, ready: false, state: "unknown", message: "Sandbox /ocr/status unreachable." };
  }
}

/**
 * Run an OCR task on a workspace image or PDF. The sandbox rasterizes PDFs to
 * PNG (via pdftoppm) and forwards each page to the local PP-OCRv6 OCR server.
 * Throws `SandboxError` (503) when the engine is not ready.
 */
export async function sandboxOcr(
  sessionId: string,
  inputPath: string,
  task: OcrTask,
): Promise<SandboxOcrResult> {
  const res = (await sandboxFetch("/ocr", {
    method: "POST",
    body: JSON.stringify({ session_id: sessionId, input_path: inputPath, task }),
    timeout: 330_000,
  })) as SandboxOcrResult;
  return res;
}

// OCR status is queried before every orchestrator run to build the tool list.
// Cache it briefly so a single user turn doesn't hammer the sandbox with one
// HTTP probe per model iteration.
const OCR_STATUS_TTL_MS = 15_000;
let _ocrStatusCache: OcrStatus | null = null;
let _ocrStatusTs = 0;

/**
 * Cached, fault-tolerant OCR status. Honors `env.AGENT_OCR_ENABLED` (when the
 * feature is globally disabled, returns deactivated immediately without a
 * network probe).
 */
export async function getOcrStatus(force = false): Promise<OcrStatus> {
  if (!env.AGENT_OCR_ENABLED) {
    return { active: false, ready: false, state: "deactivated", message: "OCR is disabled (AGENT_OCR_ENABLED=false)." };
  }
  const now = Date.now();
  if (!force && _ocrStatusCache && now - _ocrStatusTs < OCR_STATUS_TTL_MS) {
    return _ocrStatusCache;
  }
  const status = await sandboxOcrStatus();
  _ocrStatusCache = status;
  _ocrStatusTs = now;
  return status;
}

// ── Streaming file transfer + manifest ───────────────────────────────────────

export type SandboxStreamUploadResult = {
  path: string;
  size: number;
  sha256: string;
};

type StreamBody = Uint8Array | ArrayBuffer | ReadableStream<Uint8Array>;

async function parseSandboxRawError(res: Response, label: string): Promise<SandboxError> {
  const text = await res.text().catch(() => "");
  let message = `sandbox ${res.status}`;
  try {
    const parsed = JSON.parse(text) as { error?: string };
    if (parsed?.error) message = parsed.error;
  } catch {
    if (text.trim()) message = `${message}: ${text.replace(/\s+/g, " ").trim().slice(0, 400)}`;
  }
  return new SandboxError(`${label}: ${message}`, res.status);
}

/**
 * Stream raw bytes to the sandbox `/file/stream` route (no base64/JSON memory
 * blowup). Atomic replace + optional SHA-256 verification happen sandbox-side.
 */
export async function sandboxFileStreamUpload(
  sessionId: string,
  filePath: string,
  body: StreamBody,
  opts?: {
    sha256?: string;
    encoding?: "raw" | "base64";
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<SandboxStreamUploadResult> {
  const controller = new AbortController();
  const externalSignal = opts?.signal;
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 300_000);

  const params = new URLSearchParams({
    session_id: sessionId,
    path: filePath,
    encoding: opts?.encoding ?? "raw",
  });
  try {
    const res = await fetch(`${SANDBOX_BASE_URL}/file/stream?${params.toString()}`, {
      method: "POST",
      // Node's fetch requires duplex for a ReadableStream body.
      ...({ duplex: "half" } as Record<string, unknown>),
      signal: controller.signal,
      headers: {
        "Content-Type": "application/octet-stream",
        ...SANDBOX_AUTH_HEADER,
        ...(opts?.sha256 ? { "X-Sandbox-Sha256": opts.sha256 } : {}),
      },
      body: body as BodyInit,
    });
    if (!res.ok) throw await parseSandboxRawError(res, `sandbox stream upload failed (${res.status})`);
    const json = (await res.json()) as Partial<SandboxStreamUploadResult> & { error?: string };
    if (!json || typeof json.path !== "string" || typeof json.size !== "number") {
      throw new SandboxError("sandbox stream upload returned an unexpected response", 502);
    }
    return {
      path: json.path,
      size: json.size,
      sha256: json.sha256 ?? "",
    };
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Open a raw streaming download from the sandbox `/file/download` route. The
 * caller owns the returned Response body (and must cancel/consume it).
 */
export async function sandboxFileStreamDownload(
  sessionId: string,
  filePath: string,
  opts?: { signal?: AbortSignal; timeoutMs?: number; range?: { start?: number; end?: number } },
): Promise<Response> {
  const controller = new AbortController();
  const externalSignal = opts?.signal;
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onAbort, { once: true });
    controller.signal.addEventListener(
      "abort",
      () => externalSignal.removeEventListener("abort", onAbort),
      { once: true },
    );
  }
  // Header timeout only; the caller streams the body after the fetch resolves.
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 120_000);

  const params = new URLSearchParams({ session_id: sessionId, path: filePath });
  const headers: Record<string, string> = { ...SANDBOX_AUTH_HEADER };
  if (opts?.range && (opts.range.start !== undefined || opts.range.end !== undefined)) {
    headers.Range = `bytes=${opts.range.start ?? ""}-${opts.range.end ?? ""}`;
  }

  try {
    const res = await fetch(`${SANDBOX_BASE_URL}/file/download?${params.toString()}`, {
      method: "GET",
      signal: controller.signal,
      headers,
    });
    clearTimeout(timer);
    if (!res.ok) {
      throw await parseSandboxRawError(res, `sandbox download failed (${res.status})`);
    }
    return res;
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }
}

export type SandboxManifestFile = {
  path: string;
  size: number;
  mime_type: string | null;
  sha256: string;
  modified_at: string;
};

export type SandboxManifestResult = {
  files: SandboxManifestFile[];
  total_bytes: number;
  truncated: boolean;
};

/** Recursive workspace manifest (relative paths, sizes, MIME, SHA-256). */
export async function sandboxFileManifest(
  sessionId: string,
  opts?: { path?: string; maxFiles?: number; timeoutMs?: number; signal?: AbortSignal },
): Promise<SandboxManifestResult> {
  const res = (await sandboxFetch("/file/manifest", {
    method: "POST",
    body: JSON.stringify({
      session_id: sessionId,
      ...(opts?.path ? { path: opts.path } : {}),
      ...(opts?.maxFiles ? { max_files: opts.maxFiles } : {}),
    }),
    timeout: opts?.timeoutMs ?? 120_000,
    signal: opts?.signal,
  })) as Partial<SandboxManifestResult>;
  return {
    files: Array.isArray(res.files) ? res.files : [],
    total_bytes: typeof res.total_bytes === "number" ? res.total_bytes : 0,
    truncated: res.truncated === true,
  };
}
