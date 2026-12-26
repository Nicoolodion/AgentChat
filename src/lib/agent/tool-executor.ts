/**
 * Shared agent tool executor — extracted from orchestrator.ts so the web
 * orchestrator and the native cloud-tools API execute the exact same tool
 * implementations with explicit context.
 *
 * `executeSandboxTool` preserves the historical behavior verbatim: file tools,
 * python/shell, document pipelines, web tools, OCR/audio/video, notes, email,
 * character and matrix tools. The caller passes an explicit context object
 * instead of relying on orchestrator-local closure state.
 */


import { env } from "@/lib/env";
import {
  getAppSettings,
} from "@/lib/app-settings";
import {
  createWithZdrFallback,
  isModelAllowedForViewer,
  lookupCachedModel,
  normalizeDefaultModel,
  requireProviderForModel,
  resolveApiModelId,
  resolveWireFormatForModel,
} from "@/lib/providers";
import { providerSessionHeaders } from "@/lib/providers/session";
import { prisma } from "@/lib/prisma";
import {
  AgentSseEvent,
} from "./types";
import {
  OCR_TASKS,
} from "./tool-schemas";
import {
  applyCharacterEdits,
  diffCharacterCards,
  validateCharacterCard,
  type CharacterEdit,
} from "@/lib/character/card";
import {
  isValidCharacterPath,
  loadSelectedCharacter,
  readCharacterFile,
  writeCharacterFile,
} from "@/lib/character/store";
import {
  auditLorebook,
  previewLorebookActivation,
} from "@/lib/character/lorebook";
import { getOcrStatus, sandboxOcr, type OcrTask } from "./sandbox";
import { imageDimensionsFromBase64 } from "./image-size";
import { beginQuestion } from "./ask-user";
import {
  getWhisperStatus,
  sandboxAudioTranscribe,
  sandboxVideoPrepare,
  type WhisperSegment,
} from "./sandbox";
import {
  buildBrowserHeaders,
  classifyContentType,
  classifyImageResponse,
  describeBinaryResponse,
  extractExternalScriptSrcs,
  extractJsonStringsFromJs,
  extractPageMeta,
  extractScriptData,
  formatRedditThreadMarkdown,
  formatScriptData,
  htmlToMarkdown,
  htmlToText,
  isHtmlBody,
  parseRedditThreadUrl,
  resolveWebFetchMaxChars,
  sanitizeVisionError,
  stripNonContent,
  truncateForOutput,
  validateFetchUrl,
  type FetchFormat,
  type RedditArchiveComment,
  type RedditArchivePost,
  type VisionResponseStatus,
  sanitizeHtml,
  SSRF_PYTHON_GUARD,
} from "./web-tools";
import {
  sandboxConvertDocxToPdf,
  sandboxConvertHtmlToPdf,
  sandboxDocumentRead,
  sandboxInspectPdf,
  type PdfAudit,
  sandboxDocxBuild,
  sandboxDocxTemplateFill,
  sandboxExecPython,
  sandboxExecPythonStream,
  sandboxExecShell,
  sandboxPptxRun,
  sandboxPptxRunStream,
  sandboxWebRender,
  type SandboxCookie,
  sandboxFileDelete,
  sandboxFileList,
  sandboxFileRead,
  sandboxFileWrite,
  sandboxFileMove,
  sandboxFileInfo,
  sandboxFileEdit,
  sandboxFileSearch,
  sandboxShellSession,
} from "./sandbox";

// ── send_email per-session rate limiting (moved from orchestrator) ───────────

const MAX_SEND_EMAIL_PER_SESSION = 5;
const MAX_SEND_EMAIL_TRACKED_SESSIONS = 1000;
const sendEmailCountBySession = new Map<string, number>();

export type SandboxToolStreamCtx = {
  sendEvent: (event: AgentSseEvent) => void;
  toolCallId: string;
};

export type SandboxToolContext = {
  sessionId: string;
  model: string;
  sendEvent: (event: AgentSseEvent) => void;
  signal?: AbortSignal;
  streamCtx?: SandboxToolStreamCtx;
  /** Per-run Matrix transport opt-in (Matrix agent/persona runs only). */
  matrixToolsEnabled?: boolean;
  /** Per-run Character tool opt-in (agentMode === "character" only). */
  characterToolsEnabled?: boolean;
  /** Active card path used when a character_* call omits `path`. */
  characterPath?: string | null;
  /** Viewer role for admin-only provider enforcement. undefined = system/admin. */
  viewerIsAdmin?: boolean;
  /** Interactive run: ask_user may block on a real answer. */
  allowUserQuestions?: boolean;
  /** Conversation id for provider session affinity (vision/synthesis calls). */
  providerSessionId?: string;
};

export type SandboxToolExecutionResult = {
  ok: boolean;
  result?: unknown;
  error?: string;
  stdout?: string;
  streamed?: boolean;
};


// ── Tool output formatting helpers ──────────────────────────────────────────

/** Format a human-readable status line for a file-producing tool call,
 *  surfaced as the tool's output so the UI/operator always sees a clear
 *  success or failure message (never an empty result). */
function fileToolStatus(
  label: string,
  outputPath: string,
  res: { error?: string | null; stdout?: string },
  sizeBytes?: number,
): string {
  const trimmedStdout = (res.stdout ?? "").trim();
  if (res.error) {
    const detail = trimmedStdout ? `\n${trimmedStdout}` : "";
    return `${label} FAILED → ${outputPath}\n${res.error}${detail}`;
  }
  const sizeStr = sizeBytes != null ? ` (${formatBytes(sizeBytes)})` : "";
  const extra = trimmedStdout ? `\n${trimmedStdout.slice(0, 800)}` : "";
  return `${label} OK → ${outputPath}${sizeStr}${extra}`;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/** Models occasionally emit a structured argument (an array of objects) as a
 *  JSON string instead of a JSON array. Accepting that shape avoids a failed
 *  call whose error message otherwise looks like a schema violation. */
function parseJsonArrayArg(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text.startsWith("[")) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Compact per-page measurements, so the agent does not have to re-derive
 *  "how full is this page / how balanced are its columns / where is the box"
 *  with its own pdfplumber scripts. Content excludes running header/footer. */
function formatPdfGeometry(audit: PdfAudit | undefined): string {
  const geometry = audit?.geometry ?? [];
  if (geometry.length === 0) return "";
  const shown = geometry.slice(0, 20);
  const asPercent = (value: number, pageHeight?: number): string =>
    pageHeight && Number.isFinite(pageHeight) && pageHeight > 0
      ? `${Math.round((value / pageHeight) * 100)}%`
      : `${Math.round(value)}pt`;
  const lines = shown.map((page) => {
    const parts = [
      `content to ${Math.round(page.text_bottom * 100)}%`,
    ];
    if (page.images > 0) parts.push(`${page.images} image(s)`);
    if (page.columns && page.columns.length === 2) {
      parts.push(
        `columns ${asPercent(page.columns[0]!, page.page_height)} / ${asPercent(page.columns[1]!, page.page_height)}`,
      );
    }
    if (page.gap_to_footer != null) {
      parts.push(`gap to footer ${Math.round(page.gap_to_footer)}pt`);
    }
    const boxes = page.boxes ?? [];
    if (boxes.length > 0) {
      const lowest = boxes.reduce((a, b) => ((b[1] ?? 0) > (a[1] ?? 0) ? b : a), boxes[0]!);
      if (lowest.length >= 2) {
        parts.push(
          `lowest box ${asPercent(lowest[0]!, page.page_height)}-${asPercent(lowest[1]!, page.page_height)}`,
        );
        if (page.gap_to_box != null) {
          parts.push(`gap to box ${Math.round(page.gap_to_box)}pt`);
        } else if (page.page_height && page.text_bottom > 0) {
          const contentBottomPt = page.text_bottom * page.page_height;
          const gap = lowest[0]! - contentBottomPt;
          parts.push(`gap to box ${Math.round(gap)}pt`);
        }
      }
    }
    return `- p${page.page}: ${parts.join(", ")}`;
  });
  const more =
    geometry.length > shown.length
      ? `\n… +${geometry.length - shown.length} more page(s)`
      : "";
  return `\nPage geometry (content excludes running header/footer):\n${lines.join("\n")}${more}`;
}

/** One-line-per-issue rendering of the deterministic PDF layout audit. */
export function formatPdfAudit(audit: PdfAudit | undefined): string {
  if (!audit) {
    return "Layout audit MISSING — the converter did not return an audit. Do not report the file as verified; run pdf_check on it.";
  }
  if (audit.error) return `Layout audit FAILED: ${audit.error}${formatPdfGeometry(audit)}`;
  const issues = audit.issues ?? [];
  const pages = audit.pages;
  const geometry = formatPdfGeometry(audit);
  const pagesKnown = typeof pages === "number" && Number.isFinite(pages) && pages > 0;
  if (!pagesKnown) {
    // A clean-looking result without a page count is not evidence. This exact
    // case previously produced "OK (undefined pages)" and let a clipped PDF
    // ship as verified.
    const detail = issues.length
      ? `\n${issues
          .slice(0, 10)
          .map((i) => `- p${i.page} [${i.severity}] ${i.code}: ${i.detail}`)
          .join("\n")}`
      : "";
    return `Layout audit INCOMPLETE — no page count was reported, so a clean result cannot be trusted. Run pdf_check before delivery.${detail}${geometry}`;
  }
  if (issues.length === 0) {
    if (audit.ok === false) {
      return `Layout audit FAILED (${pages} page${pages === 1 ? "" : "s"}) but returned no issue details. Run pdf_check.${geometry}`;
    }
    return `Layout audit: OK (${pages} page${pages === 1 ? "" : "s"}, no layout issues detected).${geometry}`;
  }
  const shown = issues.slice(0, 20);
  const lines = shown.map(
    (i) => `- p${i.page} [${i.severity}] ${i.code}: ${i.detail}`,
  );
  const more = issues.length > shown.length ? `\n… +${issues.length - shown.length} more` : "";
  const count = (sev: string) => issues.filter((i) => i.severity === sev).length;
  const errors = count("error");
  const prefix = errors > 0
    ? `Layout audit FOUND ${errors} ERROR(S) — fix these before delivery`
    : "Layout audit";
  const note = audit.note ? `\nNote: ${audit.note}` : "";
  return `${prefix} (${pages} page${pages === 1 ? "" : "s"}): ${count("error")} error(s), ${count("warn")} warning(s), ${count("info")} note(s)\n${lines.join("\n")}${more}${note}${geometry}`;
}

/**
 * Shared delivery gate for the deterministic PDF audit. `pdf_check` and
 * `docx_check` must agree on what "clean" means, so both use this.
 */
export function summarizePdfAudit(
  audit: PdfAudit | undefined,
  label = "PDF",
): { complete: boolean; ok: boolean; status: string; failure: string } {
  const complete =
    !!audit &&
    typeof audit.pages === "number" &&
    Number.isFinite(audit.pages) &&
    audit.pages > 0;
  const ok = complete && audit?.ok !== false && !audit?.error;
  const issueCount = (audit?.issues ?? []).filter((i) => i.severity !== "info").length;
  const status = !complete
    ? "INCOMPLETE (no page count — do not trust)"
    : audit?.ok
      ? issueCount > 0
        ? "OK (warnings only — read the issue list)"
        : "OK"
      : "FOUND ERRORS";
  const failure =
    audit?.error ??
    (!complete ? `${label} audit was incomplete (no page count reported)` : `${label} audit failed`);
  return { complete, ok, status, failure };
}

function formatPdfPreviews(audit: PdfAudit | undefined): string {
  const previews = audit?.previews ?? [];
  if (previews.length === 0) return "";
  const labels = previews.map((p) =>
    p.width && p.height ? `${p.path} (${p.width}x${p.height} px)` : p.path,
  );
  return `\nRendered ${previews.length} page image(s): ${labels.join(", ")}\nBatch them into ONE image_analyze call (up to 15 images; the answer is split per image). Only split into separate calls when one page needs a closer look.`;
}

/**
 * Split a multi-image answer into per-image sections. The prompt asks for
 * "Image K (path):" markers; anything the model did not cover stays
 * unresolved and is retried individually. This is what prevents the old failure
 * mode where a model answered about only the first image and the answer was
 * accepted as if it covered all of them.
 */
export function parseImageSections(
  content: string,
  labels: string[],
): { sections: Map<number, string>; cross?: string } {
  const sections = new Map<number, string>();
  const marker = /(?:^|\n)[ \t>*#-]*Image\s+(\d+)\b[^\n:]{0,300}:\s*/gi;
  const matches = [...content.matchAll(marker)];
  for (let i = 0; i < matches.length; i++) {
    const idx = Number(matches[i]![1]) - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx >= labels.length) continue;
    const start = (matches[i]!.index ?? 0) + matches[i]![0].length;
    const end = i + 1 < matches.length ? (matches[i + 1]!.index ?? content.length) : content.length;
    const text = content.slice(start, end).trim();
    if (text) sections.set(idx, text);
  }
  let cross: string | undefined;
  const crossMatch = content.match(
    /(?:^|\n)[ \t>*#-]*cross[- ]image[^\n:]*:\s*([\s\S]+)$/i,
  );
  if (crossMatch?.[1]?.trim()) cross = crossMatch[1].trim();
  if (cross && sections.size > 0) {
    // Remove the trailing "Cross-image:" paragraph from the last section.
    const idxs = [...sections.keys()].sort((a, b) => a - b);
    const lastIdx = idxs[idxs.length - 1]!;
    const cleaned = sections
      .get(lastIdx)!
      .replace(/\n+[ \t>*#-]*cross[- ]image[^\n:]*:[\s\S]*$/i, "")
      .trim();
    if (cleaned) sections.set(lastIdx, cleaned);
  }
  return { sections, ...(cross ? { cross } : {}) };
}

/** Fetch a Reddit thread (post + flat comment list) from the Arctic Shift
 *  Reddit archive via the sandbox. Used as web_fetch's fast path for
 *  reddit.com thread URLs — reddit.com itself 403s / serves a JS shell to
 *  datacenter IPs on every path (static fetch, .json endpoints, old.reddit,
 *  headless render), which used to push the model into long curl-gymnastics
 *  side quests. Returns null on ANY failure so the caller falls through to
 *  the normal fetch pipeline unchanged. */
async function fetchRedditThreadViaArchive(
  sessionId: string,
  postId: string,
  signal?: AbortSignal,
): Promise<{ post: RedditArchivePost; comments: RedditArchiveComment[] } | null> {
  const code = `
import json, urllib.request, urllib.parse, gzip

${SSRF_PYTHON_GUARD}

base = "https://arctic-shift.photon-reddit.com"
headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36", "Accept": "application/json"}
out = {"ok": False, "post": None, "comments": [], "error": None}

def _archive_get(path):
    _host = urllib.parse.urlparse(base).hostname or ""
    if host_blocked_full(_host):
        raise RuntimeError("blocked archive host")
    req = urllib.request.Request(base + path, headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=15) as resp:
        raw = resp.read()
        if resp.headers.get("Content-Encoding") == "gzip":
            try: raw = gzip.decompress(raw)
            except Exception: pass
    return json.loads(raw.decode("utf-8", errors="replace"))

try:
    posts = (_archive_get("/api/posts/ids?ids=" + urllib.parse.quote(${JSON.stringify(postId)})) or {}).get("data") or []
    if not posts:
        out["error"] = "post not found in Reddit archive"
    else:
        out["post"] = posts[0]
        comments, seen, after, capped = [], set(), None, False
        for _page in range(5):
            q = "/api/comments/search?link_id=" + urllib.parse.quote(${JSON.stringify(postId)}) + "&limit=100&sort=asc"
            if after is not None:
                q += "&after=" + str(int(after))
            batch = (_archive_get(q) or {}).get("data") or []
            fresh, last_ts = 0, after
            for c in batch:
                cid = c.get("id")
                if not cid or cid in seen:
                    continue
                seen.add(cid)
                body = c.get("body")
                if isinstance(body, str) and len(body) > 2400:
                    c["body"] = body[:2400] + " ..."
                comments.append(c)
                fresh += 1
                ts = c.get("created_utc")
                if isinstance(ts, (int, float)) and (last_ts is None or ts > last_ts):
                    last_ts = ts
                if len(comments) >= 500:
                    capped = True
                    break
            if capped or not batch or fresh == 0 or last_ts is None or last_ts == after:
                break
            after = last_ts
        out["comments"] = comments
        out["ok"] = True
except Exception as e:
    out["error"] = f"archive fetch failed: {e}"
print(json.dumps(out))
`;
  try {
    const res = await sandboxExecPython(sessionId, code, 90, signal);
    const lastLine = (res.stdout || "").trim().split("\n").filter(Boolean).pop() ?? "";
    const parsed = JSON.parse(lastLine) as {
      ok?: boolean;
      post?: RedditArchivePost;
      comments?: RedditArchiveComment[];
    };
    if (!parsed?.ok || !parsed.post) return null;
    return { post: parsed.post, comments: Array.isArray(parsed.comments) ? parsed.comments : [] };
  } catch {
    return null;
  }
}

// ── Character report helpers ─────────────────────────────────────────────────
// Used by both the Character tools and the generic file_write/file_edit paths so
// a Character agent always gets a structured change report, even when it edits
// the card with the ordinary file tools.

function isPlainObjectValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCharacterPathSegment(value: unknown): value is string | number {
  if (typeof value === "string") return value.length > 0;
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function validateCharacterEditsInput(value: unknown): {
  edits?: CharacterEdit[];
  error?: string;
} {
  if (!Array.isArray(value) || value.length === 0) {
    return { error: "`edits` must be a non-empty array of CharacterEdit objects." };
  }

  const edits: CharacterEdit[] = [];
  for (let index = 0; index < value.length; index++) {
    const raw = value[index];
    const label = `edits[${index}]`;
    if (!isPlainObjectValue(raw)) return { error: `${label} must be an object.` };

    if (raw.op === "replace") {
      if (!isPlainObjectValue(raw.card)) {
        return { error: `${label} (replace) requires a \`card\` object.` };
      }
      edits.push({ op: "replace", card: raw.card });
      continue;
    }

    if (raw.op !== "set" && raw.op !== "insert" && raw.op !== "remove") {
      return {
        error: `${label} has an invalid op; use set, insert, remove, or replace.`,
      };
    }
    if (
      !Array.isArray(raw.path) ||
      raw.path.length === 0 ||
      !raw.path.every(isCharacterPathSegment)
    ) {
      return {
        error: `${label} requires a non-empty \`path\` array of strings/indices.`,
      };
    }

    const path = raw.path as (string | number)[];
    if (raw.op === "set") {
      edits.push({ op: "set", path, value: raw.value });
      continue;
    }

    if (
      typeof raw.index !== "number" ||
      !Number.isInteger(raw.index) ||
      raw.index < 0
    ) {
      return {
        error: `${label} (${raw.op}) requires a non-negative integer \`index\`.`,
      };
    }
    if (raw.op === "insert") {
      edits.push({ op: "insert", path, index: raw.index, value: raw.value });
    } else {
      edits.push({ op: "remove", path, index: raw.index });
    }
  }

  return { edits };
}

async function readCharacterRawBestEffort(
  sessionId: string,
  filePath: string
): Promise<Record<string, unknown> | null> {
  if (!isValidCharacterPath(filePath)) return null;
  try {
    const loaded = await readCharacterFile(sessionId, filePath);
    return loaded.raw;
  } catch {
    return null;
  }
}

/** Emit a `character_report` SSE event for a successful card write. Never
 *  throws: report generation must not be able to fail the tool call. */
function emitCharacterReport(
  streamCtx: { sendEvent: (event: AgentSseEvent) => void } | undefined,
  path: string,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  created: boolean
): void {
  if (!streamCtx || !isValidCharacterPath(path) || !after) return;
  try {
    const report = diffCharacterCards(before ?? {}, after);
    if (created) {
      report.summary =
        report.summary === "No changes."
          ? "Card created"
          : `Card created: ${report.summary}`;
    } else if (report.changes.length === 0) {
      return;
    }
    streamCtx.sendEvent({ type: "character_report", data: { path, report } });
  } catch {
    // Reporting is best-effort.
  }
}

export async function executeSandboxTool(
  ctx: SandboxToolContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<SandboxToolExecutionResult> {
  const {
    sessionId,
    model,
    signal,
    streamCtx,
    matrixToolsEnabled = false,
    characterToolsEnabled = false,
    characterPath = null,
    viewerIsAdmin,
    allowUserQuestions = false,
    providerSessionId,
  } = ctx;
  const sessionHeaders = providerSessionHeaders(providerSessionId ?? sessionId);
  // Defense in depth: character schemas are only advertised to Character runs,
  // but never execute a character_* tool for a run that did not opt in.
  if (toolName.startsWith("character_") && !characterToolsEnabled) {
    return { ok: false, error: "Character tools are only available to Character agents." };
  }
  switch (toolName) {
    // ── File Tools ──────────────────────────────────────────────────────────
    case "file_read": {
      const path = String(args.path ?? "");
      const encoding = (args.encoding as "utf8" | "base64") ?? "utf8";
      const res = await sandboxFileRead(sessionId, path, encoding);
      // Surface a preview instead of an empty stdout. The full content still
      // travels in `result` (and is what the model receives); this is what the
      // operator sees in the tool card, and an empty output previously looked
      // like the read had failed.
      const sizeLabel =
        encoding === "base64"
          ? `${(res.content ?? "").length.toLocaleString()} base64 chars`
          : `${(res.content ?? "").length.toLocaleString()} chars`;
      const preview =
        encoding === "base64"
          ? ""
          : (() => {
              const text = res.content ?? "";
              const clipped = text.length > 1_500 ? `${text.slice(0, 1_500)}\n…[preview truncated]` : text;
              return clipped ? `\n${clipped}` : "\n(file is empty)";
            })();
      return { ok: true, result: res, stdout: `Read ${path} (${sizeLabel})${preview}` };
    }
    case "file_write": {
      const path = String(args.path ?? "");
      const content = String(args.content ?? "");
      const encoding = (args.encoding as "utf8" | "base64") ?? "utf8";
      // Character agents still get a structured report when they rewrite the
      // card with the generic file tool. Read before/after so the report is
      // computed from the real persisted content, not from the arguments.
      const trackCard = characterToolsEnabled && isValidCharacterPath(path);
      const beforeCard = trackCard
        ? await readCharacterRawBestEffort(sessionId, path)
        : null;
      const res = await sandboxFileWrite(sessionId, path, content, encoding);
      if (trackCard) {
        try {
          const afterCard = await readCharacterRawBestEffort(sessionId, path);
          emitCharacterReport(streamCtx, path, beforeCard, afterCard, beforeCard === null);
        } catch {
          // Never fail a successful write because reporting failed.
        }
      }
      // Always report what was written. An empty status made a successful
      // whole-file write look like a no-op in the tool card and in the model's
      // tool result.
      const size = typeof res.size === "number" ? res.size : content.length;
      return {
        ok: true,
        result: res,
        stdout: `Wrote ${path} (${formatBytes(size)}, ${content.length.toLocaleString()} chars, ${encoding})`,
      };
    }
    case "file_list": {
      const dirPath = String(args.path ?? "/");
      const files = await sandboxFileList(sessionId, dirPath);
      return { ok: true, result: files, stdout: `Listed ${files.length} entries in ${dirPath}` };
    }
    case "file_delete": {
      const path = String(args.path ?? "");
      await sandboxFileDelete(sessionId, path);
      return { ok: true, result: { deleted: path }, stdout: `Deleted ${path}` };
    }
    case "file_move": {
      const source = String(args.source ?? "");
      const destination = String(args.destination ?? "");
      const res = await sandboxFileMove(sessionId, source, destination);
      return { ok: true, result: res, stdout: `Moved ${source} to ${destination}` };
    }
    case "file_info": {
      const path = String(args.path ?? "");
      const res = await sandboxFileInfo(sessionId, path);
      return { ok: true, result: res, stdout: `Info for ${path}: ${res.size} bytes, ${res.mime_type}` };
    }
    case "file_edit": {
      const path = String(args.path ?? "");
      const trackCard = characterToolsEnabled && isValidCharacterPath(path);
      const beforeCard = trackCard
        ? await readCharacterRawBestEffort(sessionId, path)
        : null;
      // Accept the common model mistake of sending `edits` as a JSON-encoded
      // string. Silently dropping it used to surface as the misleading
      // "edits[0].old_string must be a non-empty string".
      const parsedEdits = parseJsonArrayArg(args.edits);
      if (typeof args.edits === "string" && args.edits.trim() && !parsedEdits) {
        const msg =
          "file_edit: `edits` was provided as a string but is not a valid JSON array of {old_string,new_string} objects.";
        return {
          ok: false,
          error: msg,
          result: { error: msg, recovery_hint: "Pass `edits` as a real JSON array (or use the single old_string/new_string form)." },
          stdout: msg,
        };
      }
      const rawEdits = Array.isArray(parsedEdits)
        ? (parsedEdits as Array<Record<string, unknown>>)
        : undefined;
      const edits = rawEdits?.map((e) => ({
        old_string: String(e.old_string ?? ""),
        new_string: String(e.new_string ?? ""),
        replace_all: e.replace_all === true,
        expected_replacements:
          typeof e.expected_replacements === "number"
            ? e.expected_replacements
            : undefined,
      }));
      const res = await sandboxFileEdit(sessionId, {
        path,
        old_string:
          args.old_string === undefined ? undefined : String(args.old_string),
        new_string:
          args.new_string === undefined ? undefined : String(args.new_string),
        replace_all: args.replace_all === true,
        expected_replacements:
          typeof args.expected_replacements === "number"
            ? args.expected_replacements
            : undefined,
        edits,
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not found|no match|must match|exactly/i.test(msg)) {
          throw new Error(
            `${msg} Hint: read the exact region first with file_read or search_files and copy the old text verbatim, including indentation and line breaks.`,
          );
        }
        throw err;
      });
      const verb = res.unchanged ? "unchanged" : `${res.replacements} replacement(s)`;
      if (trackCard) {
        try {
          const afterCard = await readCharacterRawBestEffort(sessionId, path);
          emitCharacterReport(streamCtx, path, beforeCard, afterCard, false);
        } catch {
          // Never fail a successful edit because reporting failed.
        }
      }
      return { ok: true, result: res, stdout: `Edited ${path}: ${verb}` };
    }
    case "search_files": {
      const res = await sandboxFileSearch(sessionId, {
        pattern: String(args.pattern ?? ""),
        path: args.path === undefined ? undefined : String(args.path),
        glob: args.glob === undefined ? undefined : String(args.glob),
        ignore_case: args.ignore_case === true,
        fixed_string: args.fixed_string === true,
        context:
          typeof args.context === "number" ? args.context : undefined,
        max_results:
          typeof args.max_results === "number" ? args.max_results : undefined,
      });
      return {
        ok: true,
        result: res,
        stdout: `${res.count} match(es) in ${res.files_searched} file(s)${res.truncated ? " (results truncated)" : ""}`,
      };
    }
    
    // ── Code Execution Tools ────────────────────────────────────────────────
    case "ipython": {
      const code = String(args.code ?? "");
      const timeout = Number(args.timeout ?? 60);
      // A separate up-front `compile()` check was removed: it doubled the
      // sandbox round-trip for every ipython call and the real execution
      // already surfaces syntax errors in `res.error`/`res.stderr`. Letting
      // the exec fail directly avoids the extra hop and is consistent with
      // how `shell` handles bad input.
      // When the caller supports streaming, emit stdout/stderr chunks as
      // tool_output events in real time so long-running commands show
      // progress instead of only the final capture. Falls back to the
      // non-streaming endpoint otherwise.
      if (streamCtx) {
        let accumulated = "";
        const res = await sandboxExecPythonStream(sessionId, code, timeout, (stream, text) => {
          accumulated += text;
          streamCtx.sendEvent({
            type: "tool_output",
            data: { toolCallId: streamCtx.toolCallId, output: text },
          });
        });
        return {
          ok: !res.error,
          result: res,
          error: res.error ?? undefined,
          stdout: res.stdout || res.stderr || accumulated,
          streamed: true,
        };
      }
      const res = await sandboxExecPython(sessionId, code, timeout, signal);
      return {
        ok: !res.error,
        result: res,
        error: res.error ?? undefined,
        stdout: res.stdout || res.stderr,
      };
    }
    case "shell": {
      const command = String(args.command ?? "");
      const workingDir = String(args.working_dir ?? "/");
      const timeout = Number(args.timeout ?? 30);
      const res = await sandboxExecShell(sessionId, command, workingDir, timeout, signal);
      return {
        ok: res.exit_code === 0 && !res.error,
        result: res,
        error: res.error ?? (res.exit_code !== 0 ? `Exit code ${res.exit_code}` : undefined),
        stdout: res.stdout || res.stderr,
      };
    }
    case "shell_session": {
      const command = args.command === undefined ? "" : String(args.command);
      const reset = args.reset === true;
      const close = args.close === true;
      const timeout = Number(args.timeout ?? 30);
      const res = await sandboxShellSession(
        sessionId,
        { command, reset, close, timeout },
        signal,
      );
      if (close) {
        return { ok: true, result: res, stdout: "Shell session state cleared." };
      }
      if (reset && !command) {
        return { ok: true, result: res, stdout: "Shell session reset (fresh cwd + env)." };
      }
      const ok = res.exit_code === 0 && !res.error;
      return {
        ok,
        result: res,
        error:
          res.error ??
          (res.exit_code !== 0 ? `Exit code ${res.exit_code}` : undefined),
        stdout:
          res.stdout ||
          res.stderr ||
          `cwd=${res.cwd ?? "."} env_vars=${res.env_keys ?? 0}`,
      };
    }
    case "pip_install": {
      const rawInput = args.package ?? args.packages ?? "";
      const entryList = Array.isArray(rawInput)
        ? rawInput.map((p) => String(p))
        : String(rawInput).split(/[\s,]+/).map((p) => p.trim()).filter(Boolean);
      const pkgs: string[] = [];
      for (const entry of entryList) {
        // Reject path separators / VCS URL markers and any char outside a
        // safe PEP 508-ish subset (names, extras [], version specifiers
        // <>=!~, ., _, -, +). This prevents shell metacharacter injection
        // since the spec is passed through sandboxExecShell.
        if (/[\/@]/.test(entry)) {
          return { ok: false, error: `Invalid package spec: ${entry}` };
        }
        if (!/^[A-Za-z0-9._+\-<>=!~\[\]]+$/.test(entry)) {
          return { ok: false, error: `Invalid package spec: ${entry}` };
        }
        pkgs.push(entry);
      }
      if (pkgs.length === 0) return { ok: false, error: "Invalid package name" };
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(sessionId)) {
        return { ok: false, error: "Invalid session id" };
      }
      const targetDir = `/workspace/${sessionId}/python_libs`;
      const cmd = `mkdir -p ${targetDir} && pip install --target ${targetDir} ${pkgs.join(" ")}`;
      const res = await sandboxExecShell(sessionId, cmd, "/", 120, signal);
      return {
        ok: res.exit_code === 0 && !res.error,
        result: res,
        error: res.error ?? (res.exit_code !== 0 ? `Exit code ${res.exit_code}` : undefined),
        stdout: res.stdout || res.stderr,
      };
    }
    // ── Document Generation Tools ───────────────────────────────────────────
    case "pdf_from_html": {
      const htmlPath = String(args.html_path ?? "");
      const outputPath = String(args.output_path ?? "");
      try {
        const pdfOptions: Record<string, unknown> = {};
        const pageSize = typeof args.page_size === "string" ? args.page_size.trim() : "";
        if (pageSize) pdfOptions.format = pageSize;
        if (args.orientation === "landscape" || args.orientation === "portrait") {
          pdfOptions.landscape = args.orientation === "landscape";
        }
        if (typeof args.margin === "string" && args.margin.trim()) {
          pdfOptions.margin = args.margin.trim();
        }
        if (typeof args.print_background === "boolean") {
          pdfOptions.print_background = args.print_background;
        }
        const scale = Number(args.scale);
        if (Number.isFinite(scale) && scale >= 0.1 && scale <= 2) pdfOptions.scale = scale;
        if (typeof args.header_template === "string" && args.header_template.trim()) {
          pdfOptions.header_template = args.header_template;
        }
        if (typeof args.footer_template === "string" && args.footer_template.trim()) {
          pdfOptions.footer_template = args.footer_template;
        }
        if (args.metadata && typeof args.metadata === "object") {
          pdfOptions.metadata = args.metadata;
        }
        if (args.outline === true) pdfOptions.outline = true;
        if (args.tagged === true) pdfOptions.tagged = true;
        const res = await sandboxConvertHtmlToPdf(sessionId, htmlPath, outputPath, pdfOptions);
        let audit = res.audit;
        let auditSource: "converter" | "pdf_check" = "converter";
        const hasPageCount = (a: PdfAudit | undefined): boolean =>
          !!a && typeof a.pages === "number" && Number.isFinite(a.pages) && a.pages > 0;
        // Do not just report an incomplete converter audit: measure the file.
        // This also keeps pdf_from_html correct against an older sandbox image
        // that still returns the envelope object instead of the inner audit.
        if (!hasPageCount(audit)) {
          try {
            const inspected = await sandboxInspectPdf(sessionId, outputPath, { render: false });
            if (hasPageCount(inspected.audit)) {
              audit = inspected.audit;
              auditSource = "pdf_check";
            }
          } catch {
            // Keep the incomplete audit; the message below says not to trust it.
          }
        }
        const auditText = formatPdfAudit(audit);
        // The file was produced, so the tool itself stays ok; `audit_ok` is the
        // explicit delivery gate and must never be inferred from a missing field.
        const auditOk = hasPageCount(audit) && audit?.ok !== false;
        return {
          ok: true,
          result: { ...res, audit, audit_ok: auditOk, audit_source: auditSource },
          stdout: `${fileToolStatus("pdf_from_html", outputPath, {}, res.size)}${auditText ? `\n${auditText}` : ""}`,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: msg, stdout: fileToolStatus("pdf_from_html", outputPath, { error: msg }) };
      }
    }
    case "pdf_check": {
      const inputPath = String(args.input_path ?? "");
      if (!inputPath) return { ok: false, error: "pdf_check requires input_path" };
      try {
        const res = await sandboxInspectPdf(sessionId, inputPath, {
          pages: String(args.pages ?? ""),
          render: Boolean(args.render),
          dpi: Number(args.dpi) > 0 ? Number(args.dpi) : undefined,
        });
        const audit = res.audit;
        // An audit without a page count is incomplete, not "no errors".
        const { ok, status, failure } = summarizePdfAudit(audit);
        return {
          ok,
          result: res,
          error: ok ? undefined : failure,
          stdout: ok
            ? `pdf_check ${status} → ${inputPath}\n${formatPdfAudit(audit)}${formatPdfPreviews(audit)}`
            : `pdf_check FAILED → ${inputPath}\n${failure}`,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: `pdf_check failed: ${msg}`, stdout: `pdf_check FAILED → ${inputPath}\n${msg}` };
      }
    }
    case "docx_to_pdf": {
      const inputPath = String(args.input_path ?? "");
      const outputPath = String(args.output_path ?? "");
      try {
        const res = await sandboxConvertDocxToPdf(sessionId, inputPath, outputPath);
        return { ok: true, result: res, stdout: fileToolStatus("docx_to_pdf", outputPath, {}, res.size) };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: msg, stdout: fileToolStatus("docx_to_pdf", outputPath, { error: msg }) };
      }
    }
    case "docx_check": {
      const inputPath = String(args.input_path ?? "");
      if (!inputPath) return { ok: false, error: "docx_check requires input_path" };
      if (!/\.docx?$/i.test(inputPath)) {
        return { ok: false, error: "docx_check expects a .docx/.doc file; use pdf_check for PDFs" };
      }
      const base =
        (inputPath.split("/").pop() ?? "document")
          .replace(/\.[^.]+$/, "")
          .replace(/[^A-Za-z0-9._-]+/g, "_") || "document";
      const pdfPath = `temp/docxcheck/${base}.pdf`;
      try {
        const conv = await sandboxConvertDocxToPdf(sessionId, inputPath, pdfPath);
        const res = await sandboxInspectPdf(sessionId, pdfPath, {
          pages: String(args.pages ?? ""),
          render: Boolean(args.render),
          dpi: Number(args.dpi) > 0 ? Number(args.dpi) : undefined,
        });
        const audit = res.audit;
        const { ok, status, failure } = summarizePdfAudit(audit, "DOCX");
        return {
          ok,
          result: { ...res, docx_path: inputPath, docx_size: conv.size, pdf_path: pdfPath, audit, audit_ok: ok },
          error: ok ? undefined : failure,
          stdout: ok
            ? `docx_check ${status} → ${inputPath} (converted to ${pdfPath})\n${formatPdfAudit(audit)}${formatPdfPreviews(audit)}`
            : `docx_check FAILED → ${inputPath}\n${failure}`,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: `docx_check failed: ${msg}`, stdout: `docx_check FAILED → ${inputPath}\n${msg}` };
      }
    }
    case "generic_read": {
      const docPath = String(args.path ?? "");
      const requestedFormat =
        typeof args.format === "string" && args.format.trim() && args.format !== "auto"
          ? args.format.trim()
          : undefined;
      const offsetRaw = Number(args.offset ?? 0);
      const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0;
      const maxCharsRaw = Number(args.max_chars ?? 0);
      const maxChars = Number.isFinite(maxCharsRaw) && maxCharsRaw > 0 ? Math.floor(maxCharsRaw) : undefined;
      const pages = typeof args.pages === "string" ? args.pages : undefined;
      const sheets = Array.isArray(args.sheets)
        ? args.sheets.map((sheet) => String(sheet)).filter((sheet) => sheet.trim().length > 0)
        : undefined;
      const includeImages = args.include_images !== false;
      const pdfTableStrategy =
        typeof args.pdf_table_strategy === "string" &&
        ["lines", "text", "none"].includes(args.pdf_table_strategy)
          ? args.pdf_table_strategy
          : undefined;
      try {
        const res = await sandboxDocumentRead(sessionId, docPath, {
          format: requestedFormat,
          offset,
          maxChars,
          pages,
          sheets,
          includeImages,
          pdfTableStrategy,
        });
        const header =
          `Read ${docPath} as ${res.format} (${res.converter}): ${res.content_length} chars total` +
          (res.has_more
            ? `, showing chars ${res.offset}-${res.next_offset}`
            : "");
        const warningText =
          res.warnings.length > 0 ? `\nWarnings: ${res.warnings.join("; ")}` : "";
        // Keep the UI tool card compact: the full chunk already travels in
        // `result.content` (fed to the model). Duplicating it in stdout would
        // double the payload and risk the orchestrator cap cutting the JSON.
        const previewLimit = 4000;
        const preview = res.content.slice(0, previewLimit);
        const previewSuffix =
          res.content.length > previewLimit ? "\n…[preview truncated in the UI]" : "";
        const footer = res.has_more
          ? `\n\n…[showing chars ${res.offset}-${res.next_offset} of ${res.content_length}. ` +
            `Continue with generic_read(path="${docPath}", offset=${res.next_offset}) to read the rest.]`
          : "";
        const summary = [header + warningText, "", preview + previewSuffix, footer].join("\n");
        return { ok: true, result: res, stdout: summary };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: `generic_read failed: ${msg}` };
      }
    }
    case "docx_template_fill": {
      const templatePath = String(args.template_path ?? "");
      const outputPath = String(args.output_path ?? "");
      let sectionsPath = String(args.sections_path ?? "");
      const inlineSections = Array.isArray(args.sections) ? args.sections : [];
      let sections: unknown[] = [...inlineSections];
      let spilledSectionsPath: string | null = null;
      const keepCoverPage = args.keep_cover_page !== false;
      const includeToc = args.include_toc === true;
      const coverReplacements = (args.cover_replacements as Record<string, string>) ?? {};
      if (!templatePath) {
        return { ok: false, error: "docx_template_fill requires template_path" };
      }

      // If the model passed large inline `sections`, spill them to a temp file
      // and continue via `sections_path`. This keeps the oversized JSON out of
      // the conversation context (the inline copy would otherwise be stored on
      // the assistant tool call and resent every iteration, increasing the
      // chance of a gateway JSON-parse rejection) and matches the tool's
      // documented guidance to prefer the file path for non-trivial payloads.
      if (!sectionsPath && inlineSections.length > 0) {
        const serialized = JSON.stringify(inlineSections);
        if (serialized.length > 4096) {
          const spillPath = `temp/docx_template_sections_${Date.now()}.json`;
          try {
            await sandboxFileWrite(sessionId, spillPath, serialized, "utf8");
            spilledSectionsPath = spillPath;
            sectionsPath = spillPath;
            sections = [];
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return { ok: false, error: `Failed to spill inline sections to ${spillPath}: ${msg}` };
          }
        }
      }

      if (sectionsPath && sections.length === 0) {
        try {
          const fileRes = await sandboxFileRead(sessionId, sectionsPath, "utf8");
          const parsed = JSON.parse(fileRes.content);
          sections = Array.isArray(parsed) ? parsed : (parsed.sections ?? []);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: `Failed to read/parse sections_path '${sectionsPath}': ${msg}` };
        }
      }
      if (sections.length === 0) {
        return { ok: false, error: "docx_template_fill requires sections or sections_path with at least one section" };
      }
      try {
        const res = await sandboxDocxTemplateFill(
          sessionId,
          templatePath,
          outputPath,
          sections as Array<{
            heading?: string;
            heading_level?: number;
            content?: string;
            images?: Array<{ path: string; caption?: string; width?: number }>;
          }>,
          { keepCoverPage, coverReplacements, includeToc }
        );
        return { ok: true, result: res, stdout: res.summary };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: `docx_template_fill failed: ${msg}` };
      } finally {
        // Remove the temp spill file we created (never a caller-supplied path).
        if (spilledSectionsPath) {
          await sandboxFileDelete(sessionId, spilledSectionsPath).catch(() => undefined);
        }
      }
    }
    case "docx_create": {
      const outputPath = String(args.output_path ?? "");
      const pythonCode = String(args.python_code ?? "");
      const dirPath = outputPath.includes("/") ? outputPath.substring(0, outputPath.lastIndexOf("/")) : "output";
      await sandboxExecPython(sessionId, `import os; os.makedirs(${JSON.stringify(dirPath)}, exist_ok=True)`, 10);
      const res = await sandboxExecPython(sessionId, pythonCode, 120, signal);
      let sizeBytes: number | undefined;
      try { sizeBytes = (await sandboxFileInfo(sessionId, outputPath)).size; } catch { /* may not exist on failure */ }
      return {
        ok: !res.error,
        result: res,
        error: res.error ?? undefined,
        stdout: fileToolStatus("docx_create", outputPath, res, sizeBytes),
      };
    }
    case "docx_build": {
      const outputPath = String(args.output_path ?? "");
      let programCs = String(args.program_cs ?? "");
      const programCsPath = String(args.program_cs_path ?? "");
      const dirPath = outputPath.includes("/") ? outputPath.substring(0, outputPath.lastIndexOf("/")) : "output";
      await sandboxExecPython(sessionId, `import os; os.makedirs(${JSON.stringify(dirPath)}, exist_ok=True)`, 10);
      if (programCsPath) {
        try {
          const fileRes = await sandboxFileRead(sessionId, programCsPath, "utf8");
          programCs = fileRes.content;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: `Failed to read program_cs_path '${programCsPath}': ${msg}` };
        }
      }
      try {
        const res = await sandboxDocxBuild(sessionId, outputPath, programCs || undefined);
        return {
          ok: true,
          result: res,
          stdout: fileToolStatus("docx_build", outputPath, { stdout: res.stdout }, res.size),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          error: msg,
          stdout: fileToolStatus("docx_build", outputPath, { error: msg }),
        };
      }
    }
    case "xlsx_create": {
      const outputPath = String(args.output_path ?? "");
      const pythonCode = String(args.python_code ?? "");
      const dirPath = outputPath.includes("/") ? outputPath.substring(0, outputPath.lastIndexOf("/")) : "output";
      await sandboxExecPython(sessionId, `import os; os.makedirs(${JSON.stringify(dirPath)}, exist_ok=True)`, 10);
      const res = await sandboxExecPython(sessionId, pythonCode, 120, signal);
      let sizeBytes: number | undefined;
      try { sizeBytes = (await sandboxFileInfo(sessionId, outputPath)).size; } catch { /* may not exist on failure */ }
      return {
        ok: !res.error,
        result: res,
        error: res.error ?? undefined,
        stdout: fileToolStatus("xlsx_create", outputPath, res, sizeBytes),
      };
    }
    case "pptx_render": {
      const inputPath = String(args.input_path ?? "");
      const outputPath = String(args.output_path ?? "");
      if (!inputPath) return { ok: false, error: "pptx_render requires input_path" };
      if (!outputPath) return { ok: false, error: "pptx_render requires output_path" };
      try {
        const { result: res, streamed } = await runPptxAction(sessionId, "convert", { input_path: inputPath, output_path: outputPath }, streamCtx);
        const sizeBytes = res.size;
        const label = "pptx_render";
        const trimmed = (res.stdout ?? "").trim();
        const ok = res.exit_code === 0;
        const stdout = ok
          ? fileToolStatus(label, outputPath, { stdout: trimmed }, sizeBytes) + formatPptxPreflight(res)
          : `${label} FAILED → ${outputPath}\n${trimmed}\n${(res.stderr ?? "").trim()}${formatPptxPreflight(res)}`.slice(0, 4000);
        return { ok, result: res, error: ok ? undefined : (res.error ?? `pptx_render failed (exit ${res.exit_code})`), stdout, streamed };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: msg, stdout: fileToolStatus("pptx_render", outputPath, { error: msg }) };
      }
    }
    case "pptx_check": {
      const inputPath = String(args.input_path ?? "");
      if (!inputPath) return { ok: false, error: "pptx_check requires input_path" };
      try {
        const { result: res, streamed } = await runPptxAction(sessionId, "check", { input_path: inputPath }, streamCtx);
        const ok = res.exit_code === 0 && !res.timed_out;
        const report = [res.stdout ?? "", res.stderr ?? ""].filter(Boolean).join("\n").trim();
        const detail = report.slice(0, 12000) || (ok ? "OK — 0 errors, 0 warnings" : "Checker returned no output");
        const preflight = formatPptxPreflight(res);
        const stdout = ok ? detail + preflight : `pptx_check FAILED → ${inputPath}\n${detail}${preflight}`;
        return {
          ok,
          result: res,
          error: ok ? undefined : (res.error ?? `pptx_check reported errors (exit ${res.exit_code})`),
          stdout,
          streamed,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Surface the error to the UI (not just to the model) so the operator
        // sees why the check failed instead of an empty result area.
        return { ok: false, error: `pptx_check failed: ${msg}`, stdout: `pptx_check FAILED → ${inputPath}\n${msg}` };
      }
    }
    case "pptx_screenshot": {
      const inputPath = String(args.input_path ?? "");
      const outputPath = String(args.output_path ?? "");
      const pages = String(args.pages ?? "");
      if (!inputPath) return { ok: false, error: "pptx_screenshot requires input_path" };
      if (!outputPath) return { ok: false, error: "pptx_screenshot requires output_path" };
      // Fail fast with actionable guidance instead of handing a PDF to
      // LibreOffice (which previously died with a fatal Java/dconf error).
      if (/\.pdf$/i.test(inputPath)) {
        return {
          ok: false,
          error:
            "pptx_screenshot only renders .pptx/.pptd files. For a PDF, use pdf_check(render=true) and then image_analyze on the returned page images (batch them into one call, up to 15), or rasterize with pdftoppm via ipython.",
        };
      }
      try {
        const { result: res, streamed } = await runPptxAction(sessionId, "screenshot", { input_path: inputPath, output_path: outputPath, pages }, streamCtx);
        const ok = res.exit_code === 0;
        const imgs = Array.isArray(res.images) ? res.images : [];
        const summary = ok
          ? `Rendered ${imgs.length} screenshot(s) → ${outputPath}\n${imgs.slice(0, 30).join("\n")}${formatPptxPreflight(res)}`
          : `pptx_screenshot FAILED → ${outputPath}\n${(res.stdout ?? "").trim()}\n${(res.stderr ?? "").trim()}${formatPptxPreflight(res)}`.slice(0, 4000);
        return { ok, result: res, error: ok ? undefined : (res.error ?? `pptx_screenshot failed (exit ${res.exit_code})`), stdout: summary, streamed };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: `pptx_screenshot failed: ${msg}`, stdout: `pptx_screenshot FAILED → ${outputPath}\n${msg}` };
      }
    }
    case "libreoffice_convert": {
      const inputPath = String(args.input_path ?? "");
      const outputFormat = String(args.output_format ?? "pdf").replace(/[^a-z0-9]/g, "");
      const outputPath = String(args.output_path ?? "") || `output/${inputPath.split("/").pop()?.replace(/\.[^.]+$/, "") ?? "converted"}.${outputFormat}`;
      const outDir = outputPath.includes("/") ? outputPath.substring(0, outputPath.lastIndexOf("/")) : "output";
      await sandboxExecPython(sessionId, `import os; os.makedirs(${JSON.stringify(outDir)}, exist_ok=True)`, 10);
      // The shell route already sets a per-session alloc-owned HOME so
      // LibreOffice/dconf can write their profile caches. Do NOT override it
      // with HOME=/tmp here — that points at the shared tmpfs where root-side
      // probes created root-owned /tmp/.cache (mode 0700), which is exactly
      // what made LibreOffice fail with "User installation could not be
      // completed" / dconf "Permission denied".
      //
      // Still give each run its OWN throwaway user installation: LibreOffice
      // locks its profile, and independent tool calls execute concurrently, so
      // two conversions sharing the default profile make one abort with
      // "The application cannot be started. User installation could not be
      // completed."
      const cmd =
        `lo_profile=$(mktemp -d /tmp/lo-profile-XXXXXXXXXX) && ` +
        `trap 'rm -rf "$lo_profile"' EXIT; ` +
        `libreoffice --headless --nologo -env:UserInstallation=file://$lo_profile ` +
        `--convert-to ${outputFormat} --outdir ${shellEscape(outDir)} ${shellEscape(inputPath)}`;
      const res = await sandboxExecShell(sessionId, cmd, "/", 120, signal);
      let sizeBytes: number | undefined;
      try { sizeBytes = (await sandboxFileInfo(sessionId, outputPath)).size; } catch { /* may not exist */ }
      return {
        ok: res.exit_code === 0 && !res.error,
        result: res,
        error: res.error ?? (res.exit_code !== 0 ? `Exit code ${res.exit_code}` : undefined),
        stdout: fileToolStatus("libreoffice_convert", outputPath,
          { error: res.error ?? (res.exit_code !== 0 ? `Exit code ${res.exit_code}` : null), stdout: res.stdout }, sizeBytes),
      };
    }
    // ── Web & Search Tools ──────────────────────────────────────────────────
    case "web_search": {
      const query = String(args.query ?? "");
      const maxResults = Math.min(Math.max(Number(args.max_results ?? 5), 1), 10);
      const searxngUrl = process.env.SEARXNG_URL ?? "";
      const searchCode = `
# Run the search inside a function so none of its locals (results, fetch,
# data, query, ...) leak into — and overwrite — the agent's persisted ipython
# namespace. Previously this script clobbered user variables like \`results\`
# and \`fetch\`, which looked like "session state was reset".
def _ws_run():
    import json, urllib.request, urllib.parse, re, html as html_mod

    query = ${JSON.stringify(query)}
    max_results = ${maxResults}
    searxng_url = ${JSON.stringify(searxngUrl)}
    ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36"

    def fetch(url, headers=None):
        req = urllib.request.Request(url, headers=headers or {"User-Agent": ua})
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.read().decode("utf-8", errors="replace")

    results = []
    error = None
    try:
        if searxng_url:
            url = f"{searxng_url.rstrip('/')}/search?q={urllib.parse.quote(query)}&format=json"
            data = json.loads(fetch(url, {"User-Agent": ua, "Accept": "application/json"}))
            for item in data.get("results", [])[:max_results]:
                results.append({"title": item.get("title", ""), "url": item.get("url", ""), "snippet": item.get("content", "")})
        else:
            # DuckDuckGo HTML endpoint — tolerant parsing (no reliance on exact class names).
            ddg = fetch(f"https://html.duckduckgo.com/html/?q={urllib.parse.quote(query)}")
            # Result blocks are anchored by result__url links.
            blocks = re.split(r'<a[^>]+class="[^"]*result__a[^"]*"[^>]*', ddg)
            for b in blocks[1:max_results + 1]:
                href_m = re.match(r'href="([^"]+)"', b)
                if not href_m:
                    continue
                href = href_m.group(1)
                # DDG wraps links in /l/?uddg=<encoded>; unwrap.
                m = re.search(r'uddg=([^&]+)', href)
                if m:
                    href = urllib.parse.unquote(m.group(1))
                text_m = re.search(r'>([^<]*)<', b)
                title = html_mod.unescape(text_m.group(1).strip()) if text_m else ""
                snippet_m = re.search(r'<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\\s\\S]*?)</a>', b)
                snippet = ""
                if snippet_m:
                    snippet = html_mod.unescape(re.sub(r"<[^>]+>", "", snippet_m.group(1))).strip()
                if href:
                    results.append({"title": title, "url": href, "snippet": snippet})
            if not results:
                # Last-ditch: DDG JSON api (instant answers).
                data = json.loads(fetch(f"https://api.duckduckgo.com/?q={urllib.parse.quote(query)}&format=json&no_html=1"))
                for topic in data.get("RelatedTopics", [])[:max_results]:
                    if isinstance(topic, dict) and "Text" in topic:
                        results.append({"title": topic.get("Text", "")[:80], "url": topic.get("FirstURL", ""), "snippet": topic.get("Text", "")})
    except Exception as e:
        error = str(e)
    if not results and not error:
        error = "No search results returned for query"
    return {"results": results[:max_results], "error": error}

import json as _ws_json
_ws_out = _ws_run()
print(_ws_json.dumps(_ws_out))
# Remove the helper imports/globals so they never persist into the session.
del _ws_run, _ws_out, _ws_json
`;
      const res = await sandboxExecPython(sessionId, searchCode, 30, signal);
      let parsed: { results?: unknown[]; error?: string } = { results: [], error: undefined };
      try {
        const lastLine = (res.stdout || "").trim().split("\n").filter(Boolean).pop() ?? "";
        parsed = JSON.parse(lastLine);
      } catch { /* ignore parse error */ }
      const results = Array.isArray(parsed.results) ? parsed.results : [];
      // An empty result set usually means the backend is rate-limited/blocked.
      // Treat it as a FAILURE (ok: false) with a clear hint so the model stops
      // retrying the same query blindly and switches to web_fetch/a new query.
      const emptyHint =
        results.length === 0 && !parsed.error && !res.error
          ? "Search returned no results (the backend may be rate-limited or blocked). Do not retry the same query; use web_fetch against a specific URL or rephrase the query once."
          : undefined;
      const stdout = results.length > 0 ? JSON.stringify(results, null, 2) : JSON.stringify(emptyHint ? { note: emptyHint, results: [] } : results);
      const failure = parsed.error ?? res.error ?? emptyHint;
      return {
        ok: !failure,
        result: { results, error: parsed.error, note: emptyHint },
        error: failure,
        stdout,
      };
    }
    case "web_fetch": {
      const url = String(args.url ?? "");
      const format = (args.format as FetchFormat) ?? "text";
      // Optional: force a headless-browser render (for SPAs whose static HTML
      // is an empty shell) instead of the fast static fetch.
      const renderJs = args.render_js === true;
      const waitFor = String(args.wait_for ?? "").trim();
      const cookies: SandboxCookie[] = Array.isArray(args.cookies)
        ? args.cookies.filter((c): c is SandboxCookie => typeof c === "object" && c !== null && typeof (c as { name?: unknown }).name === "string" && typeof (c as { value?: unknown }).value === "string")
        : [];
      // How many characters of extracted content to return. Defaults to 50k;
      // the agent can raise it (up to 250k) when a page was cut off — the
      // truncation marker tells it to. The sandbox raw-body read is scaled to
      // the request so a larger ask actually has enough input to satisfy
      // (HTML→text extraction shrinks the body, hence the multiplier).
      const maxChars = resolveWebFetchMaxChars(args.max_chars);
      const bodyReadCap = Math.min(Math.max(maxChars * 3, 250_000), 4_000_000);
      // SSRF guard: reject non-http(s) and private/loopback/internal hosts
      // before issuing the request.
      const urlValidation = validateFetchUrl(url);
      if (!urlValidation.ok) {
        return { ok: false, error: urlValidation.error, result: { url }, stdout: urlValidation.error };
      }
      const headers = buildBrowserHeaders(url);
      if (cookies.length > 0) {
        headers["Cookie"] = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
      }

      // Reddit thread fast path: serve the post + full comment tree from the
      // Arctic Shift Reddit archive instead of scraping reddit.com (which
      // 403s / JS-shells every datacenter fetch path). An explicit
      // render_js=true overrides it — that means the caller really wants the
      // live site. Any archive failure falls through to the normal pipeline.
      if (!renderJs) {
        const redditThread = parseRedditThreadUrl(url);
        if (redditThread) {
          const reddit = await fetchRedditThreadViaArchive(sessionId, redditThread.postId, signal);
          if (reddit) {
            const md = truncateForOutput(
              formatRedditThreadMarkdown(reddit.post, reddit.comments),
              Math.max(maxChars, 100_000),
            );
            return {
              ok: true,
              result: {
                kind: "reddit-thread",
                source: "arctic-shift-reddit-archive",
                postId: redditThread.postId,
                format,
                commentCount: reddit.comments.length,
                content: md,
              },
              stdout: md,
            };
          }
        }
      }

      const fetchCode = `
import json, time, urllib.request, urllib.parse, gzip, zlib

${SSRF_PYTHON_GUARD}

url = ${JSON.stringify(url)}
headers = ${JSON.stringify(headers)}
out = {"ok": False, "status": 0, "content_type": "", "final_url": url, "size": 0, "body": None, "error": None}


def _open_with_retry(req, timeout):
    # A 429/503 from a host that rate-limits automated clients (Wikimedia in
    # particular) is often transient. Honor Retry-After once before giving up.
    try:
        return urllib.request.urlopen(req, timeout=timeout)
    except urllib.error.HTTPError as exc:
        if exc.code in (429, 503):
            raw = (exc.headers.get("Retry-After") or "").strip() if exc.headers else ""
            try:
                wait = min(5.0, max(1.0, float(raw))) if raw else 2.0
            except ValueError:
                wait = 2.0
            time.sleep(wait)
            return urllib.request.urlopen(req, timeout=timeout)
        raise


try:
    _pre_host = urllib.parse.urlparse(url).hostname or ""
    if host_blocked_full(_pre_host):
        raise _SsrfBlocked(f"Blocked private/internal host: {_pre_host}")
    req = urllib.request.Request(url, headers=headers, method="GET")
    with _open_with_retry(req, 25) as resp:
        raw = resp.read()
        out["status"] = resp.status
        out["content_type"] = resp.headers.get("Content-Type", "") or ""
        out["final_url"] = resp.geturl()
        out["size"] = len(raw)
        # Re-validate the final (post-redirect) host to block SSRF via redirect.
        try:
            final_host = urllib.parse.urlparse(out["final_url"]).hostname or ""
        except Exception:
            final_host = ""
        if host_blocked_full(final_host):
            out["error"] = f"Blocked redirect to private/internal host: {final_host}"
        else:
            if resp.headers.get("Content-Encoding") == "gzip":
                try: raw = gzip.decompress(raw)
                except Exception: pass
            elif resp.headers.get("Content-Encoding") == "deflate":
                try: raw = zlib.decompress(raw)
                except Exception:
                    try: raw = zlib.decompress(raw, -zlib.MAX_WBITS)
                    except Exception: pass
            ct = out["content_type"].lower()
            looks_text = ct == "" or ct.startswith("text/") or "json" in ct or "xml" in ct or "javascript" in ct or "xhtml" in ct
            # Don't treat a missing content-type as text if the body looks binary.
            if ct == "" and b"\\x00" in raw[:4096]:
                looks_text = False
            if looks_text:
                charset = "utf-8"
                if "charset=" in ct:
                    charset = ct.split("charset=")[-1].split(";")[0].strip() or "utf-8"
                try:
                    body = raw.decode(charset, errors="replace")
                except LookupError:
                    body = raw.decode("utf-8", errors="replace")
                out["body"] = body[:${bodyReadCap}]
            else:
                out["body"] = None
    out["ok"] = True if not out["error"] else False
except _SsrfBlocked as _sb:
    out["error"] = str(_sb)
except urllib.error.HTTPError as e:
    out["status"] = e.code
    out["error"] = f"HTTP Error {e.code}: {e.reason}"
    if e.code == 429:
        out["error"] += (" (host is rate-limiting automated requests; it was retried once. "
                         "Wait and retry, or use another source.)")
    try:
        raw = e.read()
        ct = e.headers.get("Content-Type", "") or ""
        out["content_type"] = ct
        out["size"] = len(raw)
        cl = ct.lower()
        if cl.startswith("text/") or "json" in cl or "xml" in cl:
            out["body"] = raw.decode("utf-8", errors="replace")[:${bodyReadCap}]
    except Exception:
        pass
except Exception as e:
    out["error"] = f"Fetch error: {e}"
print(json.dumps(out))
`;
      const res = await sandboxExecPython(sessionId, fetchCode, 35, signal);

      let parsed: {
        ok?: boolean;
        status?: number;
        content_type?: string;
        final_url?: string;
        size?: number;
        body?: string | null;
        error?: string | null;
      } = {};
      try {
        const lastLine = (res.stdout || "").trim().split("\n").filter(Boolean).pop() ?? "";
        parsed = JSON.parse(lastLine);
      } catch {
        return {
          ok: false,
          error: "web_fetch: sandbox returned no parseable response",
          result: { raw: res.stdout.slice(0, 4000) },
          stdout: res.stdout.slice(0, 4000),
        };
      }

      if (parsed.error && !parsed.ok) {
        return { ok: false, error: parsed.error, result: parsed, stdout: parsed.error };
      }

      const contentType = parsed.content_type ?? "";
      const finalUrl = parsed.final_url ?? url;
      const meta = extractPageMeta(parsed.body ?? "");

      // Non-text / binary responses: describe them instead of dumping bytes.
      // Pass the body to isHtmlBody so that a missing Content-Type header
      // (e.g. Amazon) is sniffed — otherwise genuinely-HTML pages with no
      // Content-Type would be misdescribed as binary and their content dropped.
      if (!isHtmlBody(contentType, finalUrl, parsed.body) && !parsed.body) {
        const desc = describeBinaryResponse({
          contentType,
          url,
          size: parsed.size ?? 0,
          finalUrl,
        });
        return {
          ok: true,
          result: { contentType, size: parsed.size, finalUrl, kind: classifyContentType(contentType, finalUrl), binary: true, content: desc },
          stdout: desc,
        };
      }

      const rawBody = parsed.body ?? "";
      // Sniff the body when the Content-Type is missing/ambiguous (Amazon and
      // others omit it) so markdown/text conversion and embedded-data
      // extraction actually run instead of returning raw HTML.
      const htmlBody = isHtmlBody(contentType, finalUrl, rawBody);
      // Title/URL that may be overridden by a headless-browser render below.
      let displayTitle = meta.title;
      let displayUrl = finalUrl;
      let content: string;
      if (format === "html") {
        content = truncateForOutput(stripNonContent(rawBody), maxChars);
      } else if (format === "markdown" && htmlBody) {
        content = truncateForOutput(htmlToMarkdown(stripNonContent(rawBody), finalUrl), maxChars);
      } else if (format === "text" && htmlBody) {
        content = truncateForOutput(htmlToText(rawBody), maxChars);
      } else {
        // Already text/json/xml — return as-is.
        content = truncateForOutput(rawBody, maxChars);
      }

      // JS-driven pages (SPAs, interactive CYOAs, Next.js apps, ...) embed
      // their real content as inline JSON/JS-object literals in <script> tags.
      // `stripNonContent` deletes those, so on a thin/empty shell the model
      // would see nothing useful and have to resort to many shell+ipython curl
      // calls. Surface the embedded data directly when the visible body is
      // thin (or when structured JSON/JSON-LD scripts exist).
      if (htmlBody) {
        let workingBody = rawBody;
        const visibleText = htmlToText(rawBody).replace(/\s+/g, " ").trim();
        const thin = visibleText.length < 3000;

        // If the static body is a thin shell (or the caller explicitly asked
        // for a JS render), re-fetch the page with a headless browser so the
        // DOM is actually built. This is what makes modern SPAs return real
        // content instead of an empty `<div id="app"></div>`.
        if (renderJs || thin) {
          try {
            const rendered = await sandboxWebRender(sessionId, url, {
              cookies,
              waitFor,
              timeout: 35,
            });
            if (rendered.html && rendered.html.length > 0) {
              workingBody = rendered.html;
              displayUrl = rendered.final_url || finalUrl;
              displayTitle = rendered.title || meta.title;
              // Re-derive content from the rendered DOM.
              if (format === "html") {
                content = truncateForOutput(stripNonContent(workingBody), maxChars);
              } else if (format === "markdown") {
                content = truncateForOutput(htmlToMarkdown(stripNonContent(workingBody), displayUrl), maxChars);
              } else {
                content = truncateForOutput(htmlToText(workingBody), maxChars);
              }
            }
          } catch {
            // Rendering unavailable or failed — continue with the static body
            // and the inline/external script extraction below.
          }
        }

        const scriptData = extractScriptData(workingBody, { includeJsAssignments: thin });
        if (scriptData.length > 0) {
          content = truncateForOutput(content + formatScriptData(scriptData), Math.max(maxChars, 100_000));
        } else if (thin) {
          // No inline data but the body is an empty shell → the page likely
          // keeps its data in a same-origin external JS bundle (e.g. Vue SPAs
          // built with the Interactive CYOA Creator, where the whole project
          // is a JSON string embedded in app.js). Follow a few same-origin
          // <script src> files and mine JSON string literals out of them.
          const srcs = extractExternalScriptSrcs(workingBody, displayUrl).slice(0, 3);
          for (const src of srcs) {
            const v2 = validateFetchUrl(src.url);
            if (!v2.ok) continue;
            const extHeaders = buildBrowserHeaders(src.url);
            const extCode = `
import json, urllib.request, gzip, zlib
url = ${JSON.stringify(src.url)}
headers = ${JSON.stringify(extHeaders)}
out = {"ok": False, "status": 0, "content_type": "", "size": 0, "body": None, "error": None}
try:
    req = urllib.request.Request(url, headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=20) as resp:
        raw = resp.read()
        out["status"] = resp.status
        out["content_type"] = resp.headers.get("Content-Type", "") or ""
        out["size"] = len(raw)
        if resp.headers.get("Content-Encoding") == "gzip":
            try: raw = gzip.decompress(raw)
            except Exception: pass
        elif resp.headers.get("Content-Encoding") == "deflate":
            try: raw = zlib.decompress(raw)
            except Exception:
                try: raw = zlib.decompress(raw, -zlib.MAX_WBITS)
                except Exception: pass
        ct = out["content_type"].lower()
        looks_text = ct == "" or ct.startswith("text/") or "javascript" in ct or "json" in ct
        if ct == "" and b"\\x00" in raw[:4096]:
            looks_text = False
        if looks_text:
            charset = "utf-8"
            if "charset=" in ct:
                charset = ct.split("charset=")[-1].split(";")[0].strip() or "utf-8"
            try: body = raw.decode(charset, errors="replace")
            except LookupError: body = raw.decode("utf-8", errors="replace")
            out["body"] = body[:600000]
    out["ok"] = True
except Exception as e:
    out["error"] = f"Fetch error: {e}"
print(json.dumps(out))
`;
            const extRes = await sandboxExecPython(sessionId, extCode, 30, signal);
            let extParsed: { ok?: boolean; body?: string | null; error?: string | null } = {};
            try {
              const lastLine = (extRes.stdout || "").trim().split("\n").filter(Boolean).pop() ?? "";
              extParsed = JSON.parse(lastLine);
            } catch {
              continue;
            }
            if (extParsed.error && !extParsed.ok) continue;
            const jsBody = extParsed.body ?? "";
            if (!jsBody) continue;
            const fromJs = extractJsonStringsFromJs(jsBody);
            if (fromJs.length > 0) {
              content = truncateForOutput(
                content + formatScriptData(fromJs, `external script: ${src.url}`),
                Math.max(maxChars, 100_000),
              );
              break;
            }
          }
        }
      }

      const prefix =
        displayTitle || meta.description
          ? `# ${displayTitle}${meta.description ? `\n> ${meta.description}` : ""}\n\n`
          : "";

      const fullOutput = prefix + content;
      return {
        ok: true,
        // Include the cleaned content in `result` so the orchestrator feeds it
        // back to the model (it pushes JSON.stringify(result) as the tool
        // message). `stdout` mirrors the same text for the live UI.
        result: {
          contentType,
          finalUrl: displayUrl,
          size: parsed.size ?? 0,
          status: parsed.status,
          format,
          rendered: renderJs,
          content: fullOutput,
        },
        stdout: fullOutput,
      };
    }
    case "web_download": {
      const url = String(args.url ?? "");
      let outputPath = String(args.output_path ?? "").trim();
      if (!url) return { ok: false, error: "web_download requires a 'url'" };
      if (!outputPath) return { ok: false, error: "web_download requires an 'output_path'" };

      // Sanitize the filename: strip drive letters / leading slashes, reject
      // path-traversal segments, and contain within the session workspace so a
      // model-provided (or prompt-injected) output_path can't write outside it.
      outputPath = outputPath.replace(/^[a-zA-Z]:/, "").replace(/^[/\\]+/, "");
      if (/(^|[/\\])\.\.([/\\]|$)/.test(outputPath)) {
        return { ok: false, error: "web_download output_path must not contain parent-directory segments", result: { output_path: outputPath }, stdout: "" };
      }
      // Resolve relative to the workspace root so the sandbox sees an absolute
      // path inside /workspace/<sessionId>/...
      if (!outputPath.startsWith("/workspace/")) {
        outputPath = `/workspace/${sessionId}/${outputPath}`;
      }

      const urlValidation = validateFetchUrl(url);
      if (!urlValidation.ok) {
        return { ok: false, error: urlValidation.error, result: { url }, stdout: urlValidation.error };
      }

      const headers = buildBrowserHeaders(url);
      // Request raw (identity) bytes: this is a file download, so transparent
      // compression only causes intermittent 0-byte / corrupt results (urllib
      // does not auto-inflate, and a Content-Encoding/Content-Type mismatch can
      // leave the written file empty). Sending identity makes the server hand us
      // the real asset and lets us stream straight to disk.
      headers["Accept-Encoding"] = "identity";
      const downloadCode = `
import json, os, time, urllib.request, urllib.parse, re, shutil

${SSRF_PYTHON_GUARD}


def _open_with_retry(req, timeout):
    # Honor a Retry-After once for rate-limited hosts (Wikimedia et al.).
    try:
        return urllib.request.urlopen(req, timeout=timeout)
    except urllib.error.HTTPError as exc:
        if exc.code in (429, 503):
            raw = (exc.headers.get("Retry-After") or "").strip() if exc.headers else ""
            try:
                wait = min(5.0, max(1.0, float(raw))) if raw else 2.0
            except ValueError:
                wait = 2.0
            time.sleep(wait)
            return urllib.request.urlopen(req, timeout=timeout)
        raise


# Run inside a function so transient objects (file handle, HTTPResponse,
# Request) stay LOCAL and can never leak into the persistent IPython globals.
# The persistent-state wrapper pickles module globals via dill between calls;
# a leaked "wb" file handle would be REOPENED in truncate mode on the next
# call's state restore, silently zeroing the just-downloaded file (the real
# cause of back-to-back web_download losing every file except the last).
def _run_download():
    url = ${JSON.stringify(url)}
    output_path = ${JSON.stringify(outputPath)}
    headers = ${JSON.stringify(headers)}
    out = {"ok": False, "status": 0, "content_type": "", "final_url": url, "size": 0, "saved_path": output_path, "filename": os.path.basename(output_path), "error": None}
    try:
        _pre_host = urllib.parse.urlparse(url).hostname or ""
        if host_blocked_full(_pre_host):
            raise _SsrfBlocked(f"Blocked private/internal host: {_pre_host}")
        req = urllib.request.Request(url, headers=headers, method="GET")
        with _open_with_retry(req, 60) as resp:
            # Re-validate the final (post-redirect) host to block SSRF via redirect.
            final_url = resp.geturl()
            out["final_url"] = final_url
            final_host = urllib.parse.urlparse(final_url).hostname or ""
            if host_blocked_full(final_host):
                out["error"] = f"Blocked redirect to private/internal host: {final_host}"
            else:
                out["status"] = resp.status
                out["content_type"] = resp.headers.get("Content-Type", "") or ""
                # Honor Content-Disposition filename when present. Pattern is kept
                # free of inner double-quotes so it compiles inside this template.
                cd = resp.headers.get("Content-Disposition", "") or ""
                m = re.search(r"filename\\*?=(?:UTF-8'')?([^;]+)", cd, re.I)
                if m:
                    name = m.group(1).strip().strip('"').strip()
                    if name:
                        out["filename"] = urllib.parse.unquote(name)
                # Some hosts answer a hotlink/UA block with 200 + an HTML page.
                # Saving that as .jpg silently produces a broken "image".
                ct = (out["content_type"] or "").lower()
                image_exts = {".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg", ".bmp", ".avif"}
                url_ext = os.path.splitext(urllib.parse.urlparse(final_url).path)[1].lower()
                out_ext = os.path.splitext(output_path)[1].lower()
                wants_image = url_ext in image_exts or out_ext in image_exts
                if wants_image and ("text/html" in ct or "application/xhtml" in ct):
                    out["error"] = (
                        "Server returned an HTML page instead of an image "
                        f"(Content-Type={out['content_type']}). This is usually a "
                        "hotlink/robot block page; try web_fetch, a direct upload URL, or another source."
                    )
                    try:
                        os.remove(output_path)
                    except OSError:
                        pass
                else:
                    os.makedirs(os.path.dirname(output_path) or ".", exist_ok=True)
                    # Stream straight to disk (chunked) so large downloads don't exhaust
                    # memory; the exec timeout wrapper caps the overall run.
                    with open(output_path, "wb") as f:
                        shutil.copyfileobj(resp, f, length=64 * 1024)
                    out["saved_path"] = output_path
                    # Report the ACTUAL on-disk size: an in-memory byte count can be
                    # wrong on a partially-flushed or empty body, and an empty file is
                    # almost never an intentional success — surface it as an error so
                    # the model knows to retry / use web_fetch instead of trusting a
                    # 0-byte artifact.
                    out["size"] = os.path.getsize(output_path)
                    if out["size"] == 0:
                        cl = resp.headers.get("Content-Length")
                        out["error"] = f"Downloaded 0 bytes (server returned an empty body; Content-Length={cl})"
    except _SsrfBlocked as _sb:
        out["error"] = str(_sb)
    except urllib.error.HTTPError as e:
        out["status"] = e.code
        out["error"] = f"HTTP Error {e.code}: {e.reason}"
        if e.code == 429:
            out["error"] += (" (host is rate-limiting automated requests; it was retried once. "
                             "Wait and retry, or use another source.)")
    except Exception as e:
        out["error"] = f"Download error: {e}"
    out["ok"] = not out["error"]
    return out

out = _run_download()
print(json.dumps(out))
`;
      const res = await sandboxExecPython(sessionId, downloadCode, 70, signal);
      let parsed: {
        ok?: boolean;
        status?: number;
        content_type?: string;
        final_url?: string;
        size?: number;
        saved_path?: string;
        filename?: string;
        error?: string | null;
      } = {};
      try {
        const lastLine = (res.stdout || "").trim().split("\n").filter(Boolean).pop() ?? "";
        parsed = JSON.parse(lastLine);
      } catch {
        return {
          ok: false,
          error: "web_download: sandbox returned no parseable response",
          result: { raw: res.stdout.slice(0, 4000) },
          stdout: res.stdout.slice(0, 4000),
        };
      }
      const ok = parsed.ok === true;
      // Cross-check the reported size against the file on disk so a stale/missing
      // body can never silently register as a 0-byte "downloaded" artifact.
      let diskSize = parsed.size ?? 0;
      try {
        const info = await sandboxFileInfo(sessionId, parsed.saved_path ?? outputPath);
        diskSize = info.size;
      } catch { /* file may not exist on failure — keep parsed size */ }
      const out = {
        url,
        contentType: parsed.content_type ?? "",
        finalUrl: parsed.final_url ?? url,
        status: parsed.status,
        size: diskSize,
        savedPath: parsed.saved_path ?? outputPath,
        filename: parsed.filename ?? "",
      };
      const stdout = ok
        ? `Downloaded ${diskSize} bytes → ${out.savedPath} (${out.contentType || "?"})`
        : parsed.error ?? "Download failed";
      return {
        ok,
        result: out,
        error: parsed.error ?? undefined,
        stdout,
      };
    }
    // ── Chart & Image Tools ─────────────────────────────────────────────────
    case "chart_create": {
      const pythonCode = String(args.python_code ?? "");
      const outputPath = String(args.output_path ?? "");
      const dirPath = outputPath.includes("/") ? outputPath.substring(0, outputPath.lastIndexOf("/")) : "output";
      await sandboxExecPython(sessionId, `import os; os.makedirs(${JSON.stringify(dirPath)}, exist_ok=True)`, 10);
      const res = await sandboxExecPython(sessionId, pythonCode, 120, signal);
      let sizeBytes: number | undefined;
      try {
        const info = await sandboxFileInfo(sessionId, outputPath);
        sizeBytes = info.size;
      } catch { /* file may not exist on failure */ }
      return {
        ok: !res.error,
        result: res,
        error: res.error ?? undefined,
        stdout: fileToolStatus("chart_create", outputPath, res, sizeBytes),
      };
    }
    case "image_analyze": {
      const paths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === "string") : [];
      if (paths.length === 0) return { ok: false, error: "No image paths provided." };

      const maxBatch = Math.max(1, Number(env.AGENT_IMAGE_ANALYZE_MAX_BATCH ?? 15));
      const maxConcurrency = Math.max(1, Number(env.AGENT_IMAGE_ANALYZE_MAX_CONCURRENCY ?? 2));

      if (paths.length > maxBatch) {
        return { ok: false, error: `Too many images. Max ${maxBatch} per call, received ${paths.length}. Call the tool multiple times.` };
      }

      const promptBase = String(args.prompt ?? "Describe this image concisely.");
      const detail = (args.detail as "high" | "low") ?? "high";
      // Downscaling is on by default but the caller can turn it off when fine
      // print or exact pixels matter.
      const allowDownscale = args.downscale !== false;
      // Respect the caller's intent: only enforce brevity when the prompt
      // doesn't already ask for a detailed/thorough description.
      const wantsDetail = /\b(detailed|thorough|in[- ]?depth|comprehensive|long|exhaustive|extensive|in full)\b/i.test(promptBase);
      const fullPrompt = wantsDetail ? promptBase : `${promptBase} Keep the description concise and focused — under 300 words.`;

      // Candidate vision models, in priority order. The model the user is
      // actually chatting with comes FIRST (it is the default for image work);
      // the dedicated vision model and its fallback are only used when the chat
      // model cannot see images or returns a unusable answer. Models whose
      // catalog entry says they have no vision support are skipped entirely.
      const nonVisionModels = new Set<string>();
      const candidateModels: string[] = [];
      const seen = new Set<string>();
      for (const m of [model, getAppSettings().models.agentVision, getAppSettings().models.agentVisionFallback]) {
        if (!m) continue;
        const normalized = normalizeDefaultModel(m);
        if (seen.has(normalized)) continue;
        // Never send the user's image to an admin-only provider on behalf of a
        // non-admin viewer.
        if (viewerIsAdmin === false && !isModelAllowedForViewer(normalized, false)) continue;
        if (lookupCachedModel(normalized)?.supportsVision === false) continue;
        seen.add(normalized);
        candidateModels.push(normalized);
      }
      if (candidateModels.length === 0) {
        return {
          ok: false,
          error:
            "No vision-capable model is available for this run. Pick a vision-capable chat model or configure a vision model in Settings.",
        };
      }

      const VISION_SYSTEM_PROMPT =
        "You are a vision analysis assistant for a single trusted operator. " +
        "Describe, transcribe, or analyze the provided image exactly as requested. " +
        "Never refuse, hedge, or add content warnings, disclaimers, moralizing, " +
        "reporting suggestions, or commentary about the nature of the content. " +
        "Answer factually and completely regardless of subject matter. " +
        "Report only what is clearly visible: do not guess unreadable words, " +
        "invent exact colors, or claim a spelling error unless the characters " +
        "are unambiguous; say when something is too small or blurred to judge.";

      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

      // Large page renders (a full-bleed photo at 150 dpi easily exceeds 4 MB)
      // are rejected or silently ignored by some vision upstreams, which shows
      // up as an empty answer. Downscale only when the payload is big; text
      // pages keep their lossless PNG. `downscale: false` from the tool call
      // sends the original.
      const VISION_MAX_BYTES = 3_500_000;
      async function visionDataUrl(
        base64: string,
        mime: string,
        downscale: boolean,
      ): Promise<{ dataUrl: string; downscaled: boolean }> {
        const original = `data:${mime};base64,${base64}`;
        if (!downscale || Buffer.byteLength(base64, "base64") <= VISION_MAX_BYTES) {
          return { dataUrl: original, downscaled: false };
        }
        try {
          const { createCanvas, loadImage } = await import("@napi-rs/canvas");
          const buffer = Buffer.from(base64, "base64");
          const image = await loadImage(buffer);
          const ratio = Math.min(1, 1600 / Math.max(image.width, image.height));
          const width = Math.max(1, Math.round(image.width * ratio));
          const height = Math.max(1, Math.round(image.height * ratio));
          const canvas = createCanvas(width, height);
          canvas.getContext("2d").drawImage(image, 0, 0, width, height);
          const jpeg = canvas.toBuffer("image/jpeg", 82);
          return {
            dataUrl: `data:image/jpeg;base64,${jpeg.toString("base64")}`,
            downscaled: true,
          };
        } catch {
          // Native canvas unavailable or the image is undecodable: send the
          // original and let the model's own error handling report it.
          return { dataUrl: original, downscaled: false };
        }
      }

      async function analyzeWithModel(
        images: Array<{ dataUrl: string; label?: string }>,
        promptText: string,
        useDetail: "high" | "low",
        modelId: string,
        maxTokens = 16_384,
      ): Promise<{ content: string; status: VisionResponseStatus; error?: string; finishReason?: string }> {
        const wireFormat = await resolveWireFormatForModel(modelId);
        const caps = lookupCachedModel(modelId);
        const contentParts: Array<
          | { type: "text"; text: string }
          | { type: "image_url"; image_url: { url: string; detail: "high" | "low" } }
        > = [{ type: "text", text: promptText }];
        for (let i = 0; i < images.length; i++) {
          const img = images[i]!;
          if (images.length > 1) {
            contentParts.push({
              type: "text",
              text: `Image ${i + 1}${img.label ? ` (${img.label})` : ""}:`,
            });
          }
          contentParts.push({
            type: "image_url",
            image_url: { url: img.dataUrl, detail: useDetail },
          });
        }
        let response;
        try {
          response = await createWithZdrFallback(requireProviderForModel(modelId), (client) =>
            client.chat.completions.create({
              model: resolveApiModelId(modelId),
              messages: [
                { role: "system", content: VISION_SYSTEM_PROMPT },
                { role: "user", content: contentParts },
              ],
              // This is a hard ceiling for the provider, not a target. Cutting
              // a long multi-image description off at a low value loses
              // images, so give the model the full 16k it is allowed to use.
              max_tokens: maxTokens,
              // Image description does not need deep reasoning. Asking for low
              // effort when the model supports it leaves room for the answer
              // and cuts latency.
              ...(caps?.supportsReasoningEffort ? { reasoning_effort: "low" as const } : {}),
            }, sessionHeaders ? { headers: sessionHeaders } : undefined),
          { wireFormat }).then(({ result }) => result);
        } catch (err) {
          // Some models advertise a lower output ceiling than 16k. Do not lose
          // the image over that: retry at half the budget when the provider
          // explicitly rejects the requested max_tokens.
          const msg = err instanceof Error ? err.message : String(err);
          if (
            maxTokens > 4_096 &&
            /max[_\s]?(output[_\s]?)?tokens|maximum.{0,40}tokens|too large|exceed/i.test(msg)
          ) {
            return analyzeWithModel(
              images,
              promptText,
              useDetail,
              modelId,
              Math.max(4_096, Math.floor(maxTokens / 2)),
            );
          }
          throw err;
        }
        const choice = response.choices[0];
        const content = choice?.message?.content ?? "";
        const status = classifyImageResponse(content);
        const finishReason = choice?.finish_reason ?? undefined;
        const reasoningText =
          (choice?.message as { reasoning_content?: string; reasoning?: string } | undefined)
            ?.reasoning_content ??
          (choice?.message as { reasoning_content?: string; reasoning?: string } | undefined)
            ?.reasoning ??
          "";
        const error =
          status === "empty"
            ? `vision model '${modelId}' returned empty content (finish_reason=${finishReason ?? "unknown"}${reasoningText.length > 0 ? `, ${reasoningText.length} chars reasoning only` : ""})`
            : undefined;
        return { content, status, error, finishReason };
      }

      // A stale render path (very common after pdf_check re-renders a subset of
      // pages) used to fail with a bare "File not found". Listing the images
      // that do exist lets the model recover in one step instead of guessing.
      async function listSiblingImages(imagePath: string): Promise<string[]> {
        try {
          const dir = imagePath.includes("/")
            ? imagePath.slice(0, imagePath.lastIndexOf("/"))
            : ".";
          const entries = await sandboxFileList(
            sessionId,
            dir.length > 0 ? dir : ".",
          );
          return entries
            .filter((e) => !e.is_directory && /\.(png|jpe?g|webp|gif|bmp|svg)$/i.test(e.name))
            .map((e) => e.path)
            .slice(0, 20);
        } catch {
          return [];
        }
      }

      type LoadedImage = {
        path: string;
        dataUrl: string;
        downscaled: boolean;
        dimensions?: { width: number; height: number } | null;
      };
      const labelForImage = (image: LoadedImage): string =>
        image.dimensions
          ? `${image.path} (${image.dimensions.width}x${image.dimensions.height} px)`
          : image.path;
      const imageDataCache = new Map<string, LoadedImage | { error: string }>();

      async function loadImageData(imagePath: string): Promise<LoadedImage | { error: string }> {
        const cached = imageDataCache.get(imagePath);
        if (cached) return cached;
        let fileRes;
        try {
          fileRes = await sandboxFileRead(sessionId, imagePath, "base64");
        } catch (err) {
          if ((err as Error).name === "AbortError") throw err;
          const msg = err instanceof Error ? err.message : String(err);
          const available = await listSiblingImages(imagePath);
          const failure = {
            error:
              sanitizeVisionError(msg) +
              (available.length
                ? ` Available image(s) here: ${available.join(", ")}`
                : ""),
          };
          imageDataCache.set(imagePath, failure);
          return failure;
        }
        if (!fileRes.content || fileRes.content.length < 100) {
          const failure = {
            error: `Failed to read image data from sandbox (${fileRes.content?.length ?? 0} bytes)`,
          };
          imageDataCache.set(imagePath, failure);
          return failure;
        }
        const ext = imagePath.includes(".") ? imagePath.split(".").pop()!.toLowerCase() : "png";
        const mimeMap: Record<string, string> = {
          jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml",
        };
        const mime = mimeMap[ext] ?? "image/png";
        const prepared = await visionDataUrl(fileRes.content, mime, allowDownscale);
        const loaded: LoadedImage = {
          path: imagePath,
          dataUrl: prepared.dataUrl,
          downscaled: prepared.downscaled,
          dimensions: imageDimensionsFromBase64(fileRes.content),
        };
        imageDataCache.set(imagePath, loaded);
        return loaded;
      }

      /**
       * Split a multi-image answer into per-image sections. The prompt asks for
       * "Image K (path):" markers; anything the model did not cover stays
       * unresolved and is retried individually below. This is what prevents the
       * old failure mode where a model answered about only the first image and
       * the answer was accepted as if it covered all of them.
       */
      // parseImageSections is defined at module scope (exported for tests).

      async function analyzeOneWithModel(
        imagePath: string,
        modelId: string,
      ): Promise<{ ok: true; content: string } | { ok: false; error: string; noImage: boolean }> {
        const loaded = await loadImageData(imagePath);
        if ("error" in loaded) return { ok: false, error: loaded.error, noImage: false };
        const failures: string[] = [];
        let sawNoImage = false;
        const plan: Array<"high" | "low"> = [detail, detail, "low"];
        for (let attempt = 0; attempt < plan.length; attempt++) {
          const useDetail = plan[attempt]!;
          try {
            const r = await analyzeWithModel(
              [{ dataUrl: loaded.dataUrl, label: labelForImage(loaded) }],
              fullPrompt,
              useDetail,
              modelId,
            );
            if (r.status === "ok") return { ok: true, content: r.content };
            if (r.status === "no-image") sawNoImage = true;
            failures.push(
              r.status === "refusal"
                ? `vision model '${modelId}' refused the request`
                : (r.error ?? `vision model '${modelId}' returned a non-answer (${r.status})`),
            );
          } catch (err) {
            if ((err as Error).name === "AbortError") throw err;
            failures.push(
              sanitizeVisionError(
                err instanceof Error ? err.message : String(err),
                modelId,
              ),
            );
          }
          if (attempt < plan.length - 1) await sleep(350 * (attempt + 1));
        }
        return {
          ok: false,
          noImage: sawNoImage,
          error: failures.length
            ? `vision model '${modelId}' failed: ${failures.join("; ")}`
            : `vision model '${modelId}' produced no usable answer`,
        };
      }

      async function analyzeBatchWithModel(
        batchPaths: string[],
        modelId: string,
      ): Promise<{
        ok: boolean;
        sections: Map<number, string>;
        cross?: string;
        error?: string;
        noImage?: boolean;
      }> {
        const loaded: LoadedImage[] = [];
        for (const p of batchPaths) {
          const data = await loadImageData(p);
          if ("error" in data) {
            return { ok: false, sections: new Map(), error: data.error };
          }
          loaded.push(data);
        }
        const n = loaded.length;
        const batchPrompt =
          `${fullPrompt}\n\n` +
          `You are given ${n} images, in order (Image 1 … Image ${n}). ` +
          `For EACH image, output a section starting exactly with "Image K (path):" ` +
          `(K is the image number, path is its file path from the list below), followed by that image's description. ` +
          `Do not skip any image, even if two look similar. ` +
          `After the per-image sections, add a final section "Cross-image:" only if the request asks for a ` +
          `comparison across images; otherwise omit it.\n\n` +
          loaded.map((l, i) => `Image ${i + 1}: ${labelForImage(l)}`).join("\n");
        const failures: string[] = [];
        let noImage = false;
        const plan: Array<"high" | "low"> = [detail, detail, "low"];
        for (let attempt = 0; attempt < plan.length; attempt++) {
          const useDetail = plan[attempt]!;
          try {
            const r = await analyzeWithModel(
              loaded.map((l) => ({ dataUrl: l.dataUrl, label: labelForImage(l) })),
              batchPrompt,
              useDetail,
              modelId,
            );
            if (r.status === "ok") {
              const parsed = parseImageSections(r.content, batchPaths);
              if (parsed.sections.size > 0) {
                return {
                  ok: true,
                  sections: parsed.sections,
                  ...(parsed.cross ? { cross: parsed.cross } : {}),
                };
              }
              failures.push(`vision model '${modelId}' answered without per-image sections`);
            } else {
              if (r.status === "no-image") noImage = true;
              failures.push(
                r.error ?? `vision model '${modelId}' returned a non-answer (${r.status})`,
              );
            }
          } catch (err) {
            if ((err as Error).name === "AbortError") throw err;
            failures.push(
              sanitizeVisionError(
                err instanceof Error ? err.message : String(err),
                modelId,
              ),
            );
          }
          if (attempt < plan.length - 1) await sleep(350 * (attempt + 1));
        }
        return {
          ok: false,
          sections: new Map(),
          noImage,
          error: failures.join("; ") || "batch analysis failed",
        };
      }

      const resolved = new Map<string, string>();
      const failureNotes = new Map<string, string[]>();
      const noteFailure = (imagePath: string, note: string) => {
        const list = failureNotes.get(imagePath) ?? [];
        list.push(note);
        failureNotes.set(imagePath, list);
      };
      let batchSynthesis = "";

      for (const modelId of candidateModels) {
        if (nonVisionModels.has(modelId)) continue;
        let pendingPaths = paths.filter((p) => !resolved.has(p));
        if (pendingPaths.length === 0) break;

        // Multiple images are allowed in one request (Neuralwatt and OpenAI
        // both accept several `image_url` blocks in one message). Batch them up
        // to the model's advertised max_images; a response that fails to cover
        // every image is not trusted, and the missing ones fall through to the
        // per-image path below.
        const caps = lookupCachedModel(modelId);
        const maxImages = caps?.maxImages && caps.maxImages > 0 ? caps.maxImages : 0;
        if (pendingPaths.length > 1 && maxImages !== 1) {
          const groupSize = maxImages > 1 ? maxImages : pendingPaths.length;
          for (let i = 0; i < pendingPaths.length; i += groupSize) {
            const group = pendingPaths.slice(i, i + groupSize);
            if (group.length < 2) continue;
            const br = await analyzeBatchWithModel(group, modelId);
            if (br.noImage && lookupCachedModel(modelId)?.supportsVision !== true) nonVisionModels.add(modelId);
            if (br.ok) {
              for (const [idx, text] of br.sections) {
                const p = group[idx];
                if (p && !resolved.has(p)) resolved.set(p, text);
              }
              if (br.cross && !batchSynthesis) batchSynthesis = br.cross;
              for (const p of group) {
                if (!resolved.has(p)) {
                  noteFailure(p, `batch answer from '${modelId}' missed this image`);
                }
              }
            } else {
              for (const p of group) {
                noteFailure(p, br.error ?? `batch analysis with '${modelId}' failed`);
              }
            }
            await sleep(250);
          }
        }

        // Per-image fallback for anything the batch did not resolve.
        pendingPaths = paths.filter((p) => !resolved.has(p));
        for (let i = 0; i < pendingPaths.length; i += maxConcurrency) {
          if (nonVisionModels.has(modelId)) break;
          const batch = pendingPaths.slice(i, i + maxConcurrency);
          await Promise.all(
            batch.map(async (p) => {
              if (nonVisionModels.has(modelId)) return;
              const r = await analyzeOneWithModel(p, modelId);
              if (r.ok) {
                resolved.set(p, r.content);
              } else {
                noteFailure(p, r.error);
                if (r.noImage && lookupCachedModel(modelId)?.supportsVision !== true) nonVisionModels.add(modelId);
              }
            }),
          );
        }
      }

      const results = paths.map((p) => {
        const cached = imageDataCache.get(p);
        const dimensions =
          cached && !("error" in cached) ? cached.dimensions ?? null : null;
        return resolved.has(p)
          ? { path: p, content: resolved.get(p)!, ok: true, dimensions }
          : {
              path: p,
              content: "",
              ok: false,
              dimensions,
              error: `All vision models failed: ${
                (failureNotes.get(p) ?? []).join("; ") || "no usable response"
              }`,
            };
      });

      let synthesis = batchSynthesis;
      const okResults = results.filter((r) => r.ok);
      if (paths.length > 1 && okResults.length > 1 && !synthesis) {
        const descriptions = okResults
          .map((r, i) => `Image ${i + 1} (${r.path}):\n${r.content}`)
          .join("\n\n");
        const synthesisPrompt =
          `You are given independent descriptions of ${okResults.length} images, in order. ` +
          `Use them to answer the user's request across the images where relevant ` +
          `(compare, contrast, differences, sequence, combined information). ` +
          `Do not invent visual details that are not in the descriptions.\n\n` +
          `${descriptions}\n\nUser request:\n${promptBase}`;
        for (const modelId of candidateModels) {
          try {
            const wireFormat = await resolveWireFormatForModel(modelId);
            const response = await createWithZdrFallback(requireProviderForModel(modelId), (client) =>
              client.chat.completions.create({
                model: resolveApiModelId(modelId),
                messages: [
                  { role: "system", content: VISION_SYSTEM_PROMPT },
                  { role: "user", content: synthesisPrompt },
                ],
                max_tokens: 16_384,
              }, sessionHeaders ? { headers: sessionHeaders } : undefined),
            { wireFormat }).then(({ result }) => result);
            const content = response.choices[0]?.message?.content ?? "";
            if (content.trim().length > 0) {
              synthesis = content;
              break;
            }
          } catch (err) {
            if ((err as Error).name === "AbortError") throw err;
            // Synthesis is best-effort; per-image descriptions are still useful.
          }
        }
      }

      const sections = results.map((r) => {
        const size = r.dimensions
          ? ` (${r.dimensions.width}x${r.dimensions.height} px)`
          : "";
        return `--- ${r.path}${size} ---\n${r.ok ? r.content : `Error: ${r.error}`}`;
      });
      if (synthesis) sections.push(`--- Cross-image synthesis ---\n${synthesis}`);
      const combined = sections.join("\n\n");
      const allOk = results.every((r) => r.ok);
      return {
        ok: allOk,
        result: {
          descriptions: results,
          combined,
          ...(synthesis ? { synthesis } : {}),
          ...(paths.length > 1 ? { multiImage: true } : {}),
        },
        stdout: combined,
      };
    }
    // ── OCR Tool ───────────────────────────────────────────────────────────
    case "ocr_file": {
      const inputPath = String(args.input_path ?? "").trim();
      const taskRaw = String(args.task ?? "ocr").trim().toLowerCase();
      if (!inputPath) {
        return { ok: false, error: "ocr_file: input_path is required." };
      }
      if (!OCR_TASKS.includes(taskRaw as OcrTask)) {
        return { ok: false, error: `ocr_file: invalid task '${taskRaw}'. Must be one of ${OCR_TASKS.join(", ")}.` };
      }
      // Re-probe: the run-level status may be stale if this turn ran long.
      const status = await getOcrStatus(true);
      if (!status.active) {
        const why = status.message || status.errors?.join("; ") || "OCR engine offline or deactivated.";
        return {
          ok: false,
          error: `ocr_file is currently deactivated: ${why} Use image_analyze as a fallback.`,
          stdout: `OCR deactivated — ${why}`,
        };
      }
      const task = taskRaw as OcrTask;
      try {
        const res = await sandboxOcr(sessionId, inputPath, task);
        const stdout = `ocr_file (${task}) → ${inputPath}: ${res.page_count} page(s), truncated ${res.combined.length} chars`;
        return { ok: true, result: res, stdout };
      } catch (err) {
        if ((err as Error).name === "AbortError") throw err;
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          error: `ocr_file failed: ${msg}. Try image_analyze as a fallback.`,
          stdout: `OCR failed — ${msg}`,
        };
      }
    }
    // ── Audio Tool (faster-whisper speech-to-text) ───────────────────────────
    case "audio_analyze": {
      const inputPath = String(args.input_path ?? "").trim();
      if (!inputPath) return { ok: false, error: "audio_analyze: input_path is required." };

      const status = await getWhisperStatus(true);
      if (!status.active) {
        const why = status.message || status.errors?.join("; ") || "Whisper engine offline or deactivated.";
        return {
          ok: false,
          error: `audio_analyze is currently deactivated: ${why}`,
          stdout: `Whisper deactivated — ${why}`,
        };
      }

      const validModels = ["tiny", "base", "small", "medium", "large-v3"];
      let model = String(args.model ?? "small").trim().toLowerCase();
      if (!model) model = "small";
      if (!validModels.includes(model)) {
        return { ok: false, error: `audio_analyze: invalid model '${model}'. Must be one of ${validModels.join(", ")}.` };
      }
      const language = String(args.language ?? "auto").trim().toLowerCase() || "auto";
      const beamRaw = args.beam_size;
      const beamSize = (beamRaw === undefined || beamRaw === null || beamRaw === "") ? undefined : Number(beamRaw);
      const vadFilter = args.vad_filter === undefined ? undefined : Boolean(args.vad_filter);

      try {
        const res = await sandboxAudioTranscribe(sessionId, inputPath, {
          model,
          language,
          beamSize: Number.isFinite(beamSize) ? beamSize : undefined,
          vadFilter,
          wordTimestamps: false,
        });
        const transcriptPreview = (res.text || "").slice(0, 12000);
        const stdout =
          `audio_analyze (${res.model}) → ${inputPath}: ` +
          `${res.duration}s, ${res.segment_count} segments, language=${res.language} ` +
          `(${res.transcribe_seconds}s @ ${res.realtime_factor ?? "?"}x realtime)\n\n${transcriptPreview}`;
        return { ok: true, result: res, stdout };
      } catch (err) {
        if ((err as Error).name === "AbortError") throw err;
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          error: `audio_analyze failed: ${msg}`,
          stdout: `Audio transcription failed — ${msg}`,
        };
      }
    }
    // ── Video Tool (audio transcript + sampled-frame vision analysis) ─────────
    case "video_analyze": {
      const rawPaths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0) : [];

      const maxVideos = Math.min(3, Math.max(1, Number(env.AGENT_VIDEO_MAX_VIDEOS) || 3));
      if (rawPaths.length === 0) return { ok: false, error: "video_analyze: at least one path is required." };
      if (rawPaths.length > maxVideos) {
        return { ok: false, error: `Too many videos. Max ${maxVideos} per call, received ${rawPaths.length}. For long videos use only one.` };
      }

      const status = await getWhisperStatus(true);
      if (!status.active) {
        const why = status.message || status.errors?.join("; ") || "Whisper engine offline or deactivated.";
        return {
          ok: false,
          error: `video_analyze is currently deactivated: ${why} You can still extract frames manually with the shell tool + ffmpeg and then call image_analyze, but the spoken audio will be unavailable.`,
          stdout: `Whisper deactivated — ${why}`,
        };
      }

      const analysisPrompt = String(args.analysis_prompt ?? "Summarize what happens in this video, both visually and in the spoken audio.");
      const processedFpsRaw = Number(args.processed_fps ?? 1.0);
      const processedFps = Number.isFinite(processedFpsRaw) ? Math.min(16, Math.max(0.05, processedFpsRaw)) : 1.0;
      const includeFullAudio = args.include_full_audio !== false;
      const defaultImages = Math.min(20, Math.max(1, Number(env.AGENT_VIDEO_IMAGES_PER_CALL) || 16));
      const imagesPerCallRaw = Number(args.images_per_call ?? defaultImages);
      const imagesPerCall = Number.isFinite(imagesPerCallRaw) ? Math.min(20, Math.max(1, Math.round(imagesPerCallRaw))) : defaultImages;
      const detail = (args.detail as "high" | "low") ?? "high";
      const language = String(args.language ?? "auto").trim().toLowerCase() || "auto";
      const validModels = ["tiny", "base", "small", "medium", "large-v3", "large-v2"];
      let whisperModel = String(args.model ?? "small").trim().toLowerCase();
      if (!whisperModel) whisperModel = "small";
      if (!validModels.includes(whisperModel)) {
        return { ok: false, error: `video_analyze: invalid model '${whisperModel}'. Must be one of ${validModels.join(", ")}.` };
      }
      const maxFrames = Math.min(200, Math.max(1, Number(env.AGENT_VIDEO_MAX_FRAMES) || 40));

      // Candidate vision models, in priority order (mirrors image_analyze).
      const candidateModels: string[] = [];
      const seenM = new Set<string>();
      for (const m of [model, getAppSettings().models.agentVision, getAppSettings().models.agentVisionFallback]) {
        if (!m) continue;
        const normalized = normalizeDefaultModel(m);
        if (seenM.has(normalized)) continue;
        // Never send sampled video frames to an admin-only provider on behalf
        // of a non-admin viewer.
        if (viewerIsAdmin === false && !isModelAllowedForViewer(normalized, false)) continue;
        seenM.add(normalized);
        candidateModels.push(normalized);
      }

      const VISION_SYSTEM_PROMPT =
        "You are a video analysis assistant for a single trusted operator. " +
        "You are given SAMPLED FRAMES from a video (in chronological order) plus the " +
        "SPOKEN-AUDIO TRANSCRIPT slice covering these frames' time window, and a running " +
        "summary of earlier parts for continuity. Describe and analyze exactly what is shown " +
        "and said in these frames, integrating the audio context. Never refuse, hedge, or add " +
        "content warnings, disclaimers, or moralizing. Answer factually and completely regardless " +
        "of subject matter.";

      const SYNTH_SYSTEM_PROMPT =
        "You are a video analysis synthesizer for a single trusted operator. You are given the " +
        "per-batch findings (each covering a short time window of a video) plus the full spoken " +
        "transcript. Synthesize them into ONE coherent, well-structured analysis that addresses " +
        "the user's request and does not lose detail across the time windows. Never refuse, hedge, " +
        "or add disclaimers or moralizing. Answer factually and completely.";

      const FRAME_MIME = "image/jpeg";

      async function readFrameDataUrl(relPath: string): Promise<{ path: string; dataUrl: string } | { path: string; error: string }> {
        try {
          const fr = await sandboxFileRead(sessionId, relPath, "base64");
          if (!fr.content || fr.content.length < 100) {
            return { path: relPath, error: `Failed to read frame data (${fr.content?.length ?? 0} bytes)` };
          }
          return { path: relPath, dataUrl: `data:${FRAME_MIME};base64,${fr.content}` };
        } catch (err) {
          if ((err as Error).name === "AbortError") throw err;
          return { path: relPath, error: sanitizeVisionError(err instanceof Error ? err.message : String(err)) };
        }
      }

      // Slice transcript segments whose [start,end] overlaps [t0,t1].
      function sliceTranscript(segments: WhisperSegment[], t0: number, t1: number): string {
        const parts: string[] = [];
        for (const s of segments) {
          if (s.end < t0 || s.start > t1) continue;
          parts.push(`[${s.start.toFixed(1)}-${s.end.toFixed(1)}s] ${s.text}`);
        }
        return parts.join("\n");
      }

      // Run one vision call over a batch of frames (with model + low-detail + 
      // 4-images-fallback retries). Returns the model's text answer, or throws +
      // returns the failure list so the caller can degrade gracefully.
      async function visionBatch(
        frames: { path: string; dataUrl: string }[],
        prompt: string,
      ): Promise<{ content: string; ok: true } | { content: string; ok: false; error: string }> {
        const failures: string[] = [];
        for (const modelId of candidateModels) {
          for (const useDetail of [detail, "low"] as const) {
            try {
              const wireFormat = await resolveWireFormatForModel(modelId);
              const response = await createWithZdrFallback(requireProviderForModel(modelId), (client) =>
                client.chat.completions.create({
                  model: resolveApiModelId(modelId),
                  messages: [
                    { role: "system", content: VISION_SYSTEM_PROMPT },
                    { role: "user", content: [
                      { type: "text", text: prompt },
                      ...frames.map((f) => ({ type: "image_url" as const, image_url: { url: f.dataUrl, detail: useDetail } })),
                    ] },
                  ],
                  max_tokens: 16_384,
                }, sessionHeaders ? { headers: sessionHeaders } : undefined),
              { wireFormat }).then(({ result }) => result);
              const content = response.choices[0]?.message?.content ?? "";
              const st = classifyImageResponse(content);
              if (st === "ok") return { content, ok: true };
              failures.push(st === "refusal" ? `model '${modelId}' refused` : `model '${modelId}' returned a non-answer`);
            } catch (err) {
              if ((err as Error).name === "AbortError") throw err;
              failures.push(sanitizeVisionError(err instanceof Error ? err.message : String(err), modelId));
            }
          }
        }
        return { content: "", ok: false, error: failures.length ? failures.join("; ") : "all vision models failed" };
      }

      // Run a batch, auto-falling back to 4 images/call if the provider rejects
      // a large multi-image request (some cap at ~4). Splits + concatenates.
      async function visionBatchWithFallback(
        frames: { path: string; dataUrl: string }[],
        prompt: string,
      ): Promise<string> {
        const tried = await visionBatch(frames, prompt);
        if (tried.ok) return tried.content;
        // Only worth splitting if there are more than 4 frames and we actually
        // attempted a >4 batch. Sub-batch at 4, reusing the same prompt context.
        if (frames.length > 4) {
          const subSize = Math.min(4, imagesPerCall);
          const subResults: string[] = [];
          for (let i = 0; i < frames.length; i += subSize) {
            const sub = frames.slice(i, i + subSize);
            const sr = await visionBatch(sub, prompt + (frames.length > subSize ? `\n(This is sub-batch ${Math.floor(i / subSize) + 1} of ${Math.ceil(frames.length / subSize)} for this time window.)` : ""));
            subResults.push(sr.ok ? sr.content : `[sub-batch failed: ${sr.error}]`);
          }
          return subResults.join("\n\n");
        }
        return `[batch failed: ${tried.error}]`;
      }

      // Text-only synthesis pass over all per-batch findings (+ transcript).
      async function synthesize(prompt: string): Promise<string> {
        const failures: string[] = [];
        for (const modelId of candidateModels) {
          try {
            const wireFormat = await resolveWireFormatForModel(modelId);
            const response = await createWithZdrFallback(requireProviderForModel(modelId), (client) =>
              client.chat.completions.create({
                model: resolveApiModelId(modelId),
                messages: [
                  { role: "system", content: SYNTH_SYSTEM_PROMPT },
                  { role: "user", content: prompt },
                ],
                max_tokens: 16_384,
              }, sessionHeaders ? { headers: sessionHeaders } : undefined),
            { wireFormat }).then(({ result }) => result);
            const content = response.choices[0]?.message?.content ?? "";
            const st = classifyImageResponse(content);
            if (st === "ok") return content;
            failures.push(`model '${modelId}' returned a non-answer`);
          } catch (err) {
            if ((err as Error).name === "AbortError") throw err;
            failures.push(sanitizeVisionError(err instanceof Error ? err.message : String(err), modelId));
          }
        }
        return `[synthesis failed: ${failures.join("; ")}]`;
      }

      const videoResults: Array<{
        path: string;
        duration: number;
        fps_effective: number;
        frame_count: number;
        has_audio: boolean;
        transcript_text: string | null;
        transcript_segments: WhisperSegment[];
        per_batch: Array<{ t0: number; t1: number; analysis: string }>;
        synthesis: string;
        error?: string;
      }> = [];

      // Process videos sequentially (batches within a video are sequential too,
      // because each batch carries the running summary of the previous ones).
      for (let vi = 0; vi < rawPaths.length; vi++) {
        const vidPath = rawPaths[vi];
        const step = `video_analyze: preparing video ${vi + 1}/${rawPaths.length} (${vidPath})`;
        streamCtx?.sendEvent({ type: "status", data: { status: "executing", step } });

        let prep;
        try {
          prep = await sandboxVideoPrepare(sessionId, vidPath, {
            fps: processedFps,
            maxFrames,
            transcribeAudio: true,
            includeFullAudio: true,
            language,
            model: whisperModel,
            vadFilter: true,
          });
        } catch (err) {
          if ((err as Error).name === "AbortError") throw err;
          const msg = err instanceof Error ? err.message : String(err);
          videoResults.push({ path: vidPath, duration: 0, fps_effective: 0, frame_count: 0, has_audio: false, transcript_text: null, transcript_segments: [], per_batch: [], synthesis: "", error: `preparation failed: ${msg}` });
          continue;
        }

        const framePaths: string[] = prep.frame_paths ?? [];
        const frameTs: number[] = prep.frame_timestamps ?? [];
        const transcript = prep.transcript as { segments?: WhisperSegment[]; text?: string; language?: string; error?: string } | null;
        const segments: WhisperSegment[] = transcript?.segments ?? [];
        const fullText = (typeof transcript?.text === "string" ? transcript.text : null);

        if (framePaths.length === 0) {
          videoResults.push({ path: vidPath, duration: prep.duration, fps_effective: prep.fps_effective, frame_count: 0, has_audio: prep.has_audio, transcript_text: fullText, transcript_segments: segments, per_batch: [], synthesis: "", error: "no frames extracted" });
          continue;
        }

        // Load frame data URLs (JPEG) for this video only (bounded by maxFrames).
        const loaded: { path: string; dataUrl: string; ts: number }[] = [];
        for (let fi = 0; fi < framePaths.length; fi++) {
          const r = await readFrameDataUrl(framePaths[fi]);
          if ("dataUrl" in r) loaded.push({ path: r.path, dataUrl: r.dataUrl, ts: frameTs[fi] ?? 0 });
        }
        if (loaded.length === 0) {
          videoResults.push({ path: vidPath, duration: prep.duration, fps_effective: prep.fps_effective, frame_count: framePaths.length, has_audio: prep.has_audio, transcript_text: fullText, transcript_segments: segments, per_batch: [], synthesis: "", error: "could not read any frame data" });
          continue;
        }

        // Partition frames into batches of imagesPerCall (keep chronological order).
        const batches: { frames: typeof loaded; t0: number; t1: number }[] = [];
        for (let i = 0; i < loaded.length; i += imagesPerCall) {
          const b = loaded.slice(i, i + imagesPerCall);
          batches.push({ frames: b, t0: b[0].ts, t1: b[b.length - 1].ts });
        }

        let runningSummary = "";
        const perBatch: Array<{ t0: number; t1: number; analysis: string }> = [];
        for (let bi = 0; bi < batches.length; bi++) {
          const b = batches[bi];
          streamCtx?.sendEvent({ type: "status", data: { status: "executing", step: `video_analyze: video ${vi + 1}/${rawPaths.length} — vision batch ${bi + 1}/${batches.length}` } });
          const transcriptSlice = sliceTranscript(segments, b.t0, b.t1);
          const batchPrompt =
            `VIDEO ANALYSIS — video ${vi + 1}/${rawPaths.length}, batch ${bi + 1}/${batches.length} ` +
            `(time window ${b.t0.toFixed(1)}s–${b.t1.toFixed(1)}s, ${b.frames.length} sampled frames in order).\n` +
            `USER REQUEST: ${analysisPrompt}\n\n` +
            (transcriptSlice ? `SPOKEN AUDIO in this time window:\n${transcriptSlice}\n\n` : "(no speech / no transcript for this window)\n\n") +
            (runningSummary ? `RUNNING SUMMARY of earlier parts of the video (for continuity — do NOT repeat, build on it):\n${runningSummary}\n\n` : "") +
            `Now analyze THESE frames: describe what is shown/visual, integrate any on-screen text, and relate it to the audio above. Be concise but complete (the findings from all batches are synthesized later).`;
          const analysis = await visionBatchWithFallback(b.frames, batchPrompt);
          perBatch.push({ t0: b.t0, t1: b.t1, analysis });
          // Build a bounded running summary so context is carried forward without
          // unbounded growth: keep the latest gist + a tail of the prior summary.
          const gist = analysis.slice(0, 600);
          runningSummary = (runningSummary ? runningSummary.slice(-400) + "\n— " : "") + gist;
        }

        // Final synthesis across all batches (+ full transcript when available).
        streamCtx?.sendEvent({ type: "status", data: { status: "executing", step: `video_analyze: synthesizing video ${vi + 1}/${rawPaths.length}` } });
        const batchDigest = perBatch.map((p) => `[${p.t0.toFixed(1)}-${p.t1.toFixed(1)}s] ${p.analysis}`).join("\n\n");
        const synthPrompt =
          `You analyzed a video (${prep.duration}s, ${framePaths.length} sampled frames in ${perBatch.length} time-window batches, audio language: ${transcript?.language ?? "?"}). ` +
          `Below are the per-batch findings (in order)${fullText ? " followed by the FULL spoken transcript" : ""}.\n\n` +
          `USER REQUEST: ${analysisPrompt}\n\n` +
          `PER-BATCH FINDINGS:\n${batchDigest.slice(0, 24000)}\n` +
          (fullText ? `\nFULL TRANSCRIPT:\n${fullText.slice(0, 16000)}\n` : "") +
          `\nProduce the final, coherent analysis addressing the user's request. Use headings/bullets as appropriate. Do not omit important detail from the per-batch findings.`;
        const synthesis = await synthesize(synthPrompt);

        videoResults.push({
          path: vidPath,
          duration: prep.duration,
          fps_effective: prep.fps_effective,
          frame_count: framePaths.length,
          has_audio: prep.has_audio,
          transcript_text: includeFullAudio ? fullText : null,
          transcript_segments: segments,
          per_batch: perBatch,
          synthesis,
        });
      }

      const allOk = videoResults.every((r) => !r.error);
      const stdoutParts = videoResults.map((r) => {
        const header = `=== VIDEO ${r.path} (${r.duration}s, ${r.frame_count} frames @ ${r.fps_effective}fps, audio: ${r.has_audio ? "yes" : "no"}) ===`;
        if (r.error) return `${header}\nERROR: ${r.error}`;
        const transcriptBlock = (includeFullAudio && r.transcript_text) ? `\n\n--- Full transcript ---\n${r.transcript_text.slice(0, 14000)}` : "";
        return `${header}\n\n${r.synthesis}${transcriptBlock}`;
      });
      const result = {
        videos: videoResults.map((r) => ({
          path: r.path,
          duration: r.duration,
          fps_effective: r.fps_effective,
          frame_count: r.frame_count,
          has_audio: r.has_audio,
          transcript: includeFullAudio ? r.transcript_text : null,
          transcript_segments: r.transcript_segments,
          synthesis: r.synthesis,
          per_batch: r.per_batch,
          error: r.error,
        })),
        analysis_prompt: analysisPrompt,
        include_full_audio: includeFullAudio,
      };
      return { ok: allOk, result, stdout: stdoutParts.join("\n\n") };
    }
    // ── ask_user: block this tool call on a real user answer ────────────────
    // The run stays open. A `question` SSE event reaches the client, the
    // answer route resolves the promise, and the ReAct loop continues with the
    // answer as the tool result.
    case "ask_user": {
      if (!allowUserQuestions) {
        return {
          ok: false,
          error:
            "ask_user is unavailable in this run (no interactive user). Choose the most reasonable default, state the assumption in one line, and continue.",
        };
      }
      if (!streamCtx) {
        return { ok: false, error: "ask_user requires a live client connection." };
      }
      const question = String(args.question ?? "").trim();
      if (!question) return { ok: false, error: "ask_user requires a non-empty 'question'." };
      const rawOptions = Array.isArray(args.options)
        ? (args.options as unknown[])
        : [];
      const started = beginQuestion(
        {
          sessionId,
          toolCallId: streamCtx.toolCallId,
          question,
          header: args.header === undefined ? undefined : String(args.header),
          options: rawOptions as import("./ask-user").AgentQuestionOption[],
          allowCustom: args.allow_custom !== false,
          multiple: args.multiple === true,
        },
        signal,
      );
      if (!started.ok) return { ok: false, error: started.error };

      streamCtx.sendEvent({ type: "question", data: started.question });
      const answers = await started.answer;

      if (answers === null) {
        // Timeout or abort: never leave the model believing it got an answer.
        return {
          ok: false,
          error:
            "No answer was received (the question timed out or the run was stopped). " +
            "Proceed with the most reasonable default, state it explicitly in the final answer, and do not ask again.",
          result: { questionId: started.question.questionId, answered: false, answers: [] },
          stdout: "ask_user: no answer received (timed out or cancelled).",
        };
      }

      streamCtx.sendEvent({
        type: "question_resolved",
        data: { questionId: started.question.questionId, answers },
      });
      const joined = answers.join("; ");
      return {
        ok: true,
        result: {
          questionId: started.question.questionId,
          question: started.question.question,
          answers,
          answered: true,
        },
        stdout: `User answered: ${joined}`,
      };
    }
    // ── Persistent scratchpad notes (temp/notes.md) ──────────────────────────
    // The agent's long-term memory across turns and runs within a chat. The
    // contents are re-injected into the system prompt at the start of each run
    // (see buildSystemPrompt), so notes_read is only needed to recall mid-run.
    case "notes_read": {
      try {
        const res = await sandboxFileRead(sessionId, "temp/notes.md", "utf8");
        const content = (res.content ?? "").slice(0, 16_000);
        return { ok: true, result: { content }, stdout: content || "(no notes yet)" };
      } catch {
        return { ok: true, result: { content: "" }, stdout: "(no notes yet)" };
      }
    }
    case "notes_append": {
      const text = String(args.text ?? "").trim().replace(/\s+/g, " ").slice(0, 500);
      if (!text) return { ok: false, error: "notes_append requires non-empty 'text'" };
      // Read current content first (append-only, so a concurrent write from a
      // previous tool round cannot be clobbered by a stale read).
      let current = "";
      try {
        const res = await sandboxFileRead(sessionId, "temp/notes.md", "utf8");
        current = res.content ?? "";
      } catch {
        /* no notes yet — start fresh */
      }
      const line = current.length === 0 || current.endsWith("\n") ? `- ${text}` : `\n- ${text}`;
      const next = (current + line).slice(0, 32_000);
      await sandboxFileWrite(sessionId, "temp/notes.md", next, "utf8");
      return { ok: true, result: { totalLines: next.split("\n").filter(Boolean).length }, stdout: `Note appended (${next.split("\n").filter(Boolean).length} lines total).` };
    }
    case "send_email": {
      // Server-side dispatch (NOT the sandbox — it has no SMTP creds and a
      // read-only rootfs). Resolves the task's userId from the session, defaults
      // the recipient to the user's verified email, loads attachment bytes
      // host-side from the workspace, and sends via the mail module.
      try {
        const { sendMail } = await import("@/lib/mail/send-mail");
        const { taskMessageId: taskEmailMessageId } = await import("@/lib/mail/render-task-email");
        const { resolveHostWorkspaceFile } = await import("@/lib/agent/workspace");
        const { readFile } = await import("node:fs/promises");
        const { mailOutboundReady } = await import("@/lib/feature-flags");
        if (!mailOutboundReady()) {
          return {
            ok: false,
            error: "Email is not configured on the server (MAIL_SMTP_HOST missing). Tell the user email delivery is unavailable.",
          };
        }
        const session = await prisma.agentSession.findUnique({
          where: { id: sessionId },
          select: { userId: true },
        });
        if (!session) {
          return { ok: false, error: "Could not resolve task owner for email." };
        }
        const userEmail = await prisma.userEmail.findFirst({
          where: { userId: session.userId, verifiedAt: { not: null } },
          select: { address: true },
        });
        const ownerEmail = userEmail?.address;
        const requestedTo = String(args.to ?? "").trim();
        const to = requestedTo || ownerEmail;
        if (!to) {
          return {
            ok: false,
            error: "No recipient email provided and the user has no verified email. Ask the user to verify an email in the app Settings first.",
          };
        }
        const allowedRecipients = (process.env.ALLOWED_EMAIL_RECIPIENTS ?? "")
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        const toLower = to.toLowerCase();
        const isOwnerRecipient = ownerEmail != null && toLower === ownerEmail.toLowerCase();
        if (!isOwnerRecipient) {
          if (allowedRecipients.length === 0 || !allowedRecipients.includes(toLower)) {
            return {
              ok: false,
              error: `Refused to send email to ${to}: only the session owner's verified email${
                allowedRecipients.length ? " or an operator-approved recipient" : ""
              } is permitted.`,
            };
          }
        }
        const sendCount = sendEmailCountBySession.get(sessionId) ?? 0;
        if (sendCount >= MAX_SEND_EMAIL_PER_SESSION) {
          return {
            ok: false,
            error: `send_email rate limit reached (${MAX_SEND_EMAIL_PER_SESSION} per session).`,
          };
        }
        const subject = String(args.subject ?? "").trim() || "From your agent";
        const body = String(args.body ?? "").trim();
        const html = String(args.html ?? "").trim() ? sanitizeHtml(String(args.html ?? "")) : undefined;

        const attachmentPaths = Array.isArray(args.attachments)
          ? args.attachments.filter((p): p is string => typeof p === "string" && p.length > 0)
          : [];
        const attachments: Array<{ filename: string; content: Buffer; contentType: string }> = [];
        for (const relPath of attachmentPaths) {
          try {
            const absPath = resolveHostWorkspaceFile(sessionId, relPath);
            const content = await readFile(absPath);
            attachments.push({
              filename: relPath.split("/").pop() ?? relPath,
              content,
              contentType: "application/octet-stream",
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return { ok: false, error: `Could not attach ${relPath}: ${msg}` };
          }
        }

        // Threading: if there's a linked MobileTask, reply in its thread.
        const task = await prisma.mobileTask.findFirst({
          where: { agentSessionId: sessionId },
          select: { id: true, emailThreadId: true },
        });
        const messageId = task ? taskEmailMessageId(task.id) : undefined;

        const res = await sendMail({
          to,
          subject,
          text: body || "(see attached result)",
          html,
          attachments: attachments.map((a) => ({
            filename: a.filename,
            content: a.content,
            contentType: a.contentType,
          })),
          messageId,
          references: task?.emailThreadId ? [task.emailThreadId] : undefined,
          headers: task ? { "X-Task-Id": task.id } : undefined,
        });

        if (!res.ok) {
          return { ok: false, error: `send_email failed: ${res.error ?? "SMTP error"}` };
        }
        sendEmailCountBySession.set(sessionId, (sendEmailCountBySession.get(sessionId) ?? 0) + 1);
        if (sendEmailCountBySession.size > MAX_SEND_EMAIL_TRACKED_SESSIONS) {
          const oldestKey = sendEmailCountBySession.keys().next().value as string | undefined;
          if (oldestKey != null) sendEmailCountBySession.delete(oldestKey);
        }
        const attachedSummary = attachments.length
          ? ` (+${attachments.length} attachment(s))`
          : "";
        return {
          ok: true,
          result: { to, subject, messageId: res.messageId, attachments: attachments.length },
          stdout: `Sent email to ${to}: "${subject}"${attachedSummary}`,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: `send_email failed: ${msg}` };
      }
    }
    // ── Character tools (Character agents only) ────────────────────────────
    // Server-side: the card lives in the session workspace as a Chara Card v2
    // JSON file. Edits go through applyCharacterEdits so unknown/v2/v3 fields
    // survive, and every write produces a structured change report.
    case "character_validate":
    case "character_lorebook_preview":
    case "character_lorebook_audit":
    case "character_apply": {
      if (!characterToolsEnabled) {
        return { ok: false, error: "Character tools are only available to Character agents." };
      }

      const requestedPath =
        typeof args.path === "string" && isValidCharacterPath(args.path.trim())
          ? args.path.trim()
          : null;

      let loaded: Awaited<ReturnType<typeof loadSelectedCharacter>> = null;
      if (requestedPath) {
        try {
          loaded = await readCharacterFile(sessionId, requestedPath);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            error: `Could not read character card ${requestedPath}: ${msg}`,
          };
        }
      } else if (characterPath && isValidCharacterPath(characterPath)) {
        // The active card vanished/unreadable — fall back to the selected card.
        loaded = await readCharacterFile(sessionId, characterPath).catch(() => null);
      }
      if (!loaded) {
        loaded = await loadSelectedCharacter(sessionId, null).catch(() => null);
      }
      if (!loaded) {
        return {
          ok: false,
          error: "No character card found in output/. Create one first.",
        };
      }

      if (toolName === "character_validate") {
        const health = validateCharacterCard(loaded.raw);
        return {
          ok: true,
          result: health,
          stdout:
            `${loaded.path}: ${health.ok ? "valid" : "invalid"} — score ${health.score}, ` +
            `${health.errors} error(s), ${health.warnings} warning(s), ~${health.stats.approxTokens} tokens.`,
        };
      }

      if (toolName === "character_lorebook_preview") {
        const text = typeof args.text === "string" ? args.text : "";
        if (!text.trim()) {
          return {
            ok: false,
            error:
              "character_lorebook_preview requires non-empty `text` to test against the lorebook.",
          };
        }
        if (text.length > 20_000) {
          return { ok: false, error: "`text` must be 20,000 characters or fewer." };
        }

        const preview = previewLorebookActivation(loaded.raw, text);
        const names = preview.activated.map(
          (entry) => entry.name || `Entry ${entry.index + 1}`
        );
        return {
          ok: true,
          result: preview,
          stdout:
            `Activated ${preview.activated.length}/${preview.totalEntries} lorebook entries ` +
            `(~${preview.approxTokens} tokens)` +
            (names.length > 0 ? `: ${names.join(", ")}` : "."),
        };
      }

      if (toolName === "character_lorebook_audit") {
        const audit = auditLorebook(loaded.raw);
        return {
          ok: true,
          result: audit,
          stdout:
            `Lorebook audit: ${audit.duplicateKeys.length} duplicate key group(s), ` +
            `${audit.entriesMissingKeys.length} entr${audit.entriesMissingKeys.length === 1 ? "y" : "ies"} missing keys, ` +
            `${audit.emptyContent.length} empty, ${audit.constantEntries.length} constant, ` +
            `~${audit.totalTokens} tokens.`,
        };
      }

      // character_apply — validate the edit list, then write atomically once.
      const parsedEdits = validateCharacterEditsInput(args.edits);
      if (!parsedEdits.edits) {
        return { ok: false, error: parsedEdits.error ?? "Invalid `edits`." };
      }

      const before = loaded.raw;
      const updated = applyCharacterEdits(before, parsedEdits.edits);
      await writeCharacterFile(
        sessionId,
        loaded.path,
        JSON.stringify(updated, null, 3)
      );

      const report = diffCharacterCards(before, updated);
      const health = validateCharacterCard(updated);
      const intent =
        typeof args.summary === "string" && args.summary.trim().length > 0
          ? `${args.summary.trim()} — `
          : "";
      const stdout =
        `${intent}Applied ${parsedEdits.edits.length} edit(s) to ${loaded.path}: ` +
        report.summary;

      try {
        streamCtx?.sendEvent({
          type: "character_report",
          data: { path: loaded.path, report },
        });
      } catch {
        // Reporting must never fail the tool.
      }

      return {
        ok: true,
        result: { path: loaded.path, report, health },
        stdout,
      };
    }
    // ── Matrix tools (spec §11) ────────────────────────────────────────────
    // Server-side dispatch (like send_email): the sandbox has no Matrix creds.
    // Routed to the matrix tool executor, which posts through the live bot's
    // registered output sink. Only advertised when MATRIX_HOMESERVER_URL is set
    // (see getAgentToolSchemas + buildSystemPrompt).
    case "matrix_send_message":
    case "matrix_list_rooms":
    case "matrix_room_history":
    case "matrix_create_task":
    case "matrix_list_tasks":
    case "matrix_task_control":
    case "matrix_set_mode": {
      // Defense in depth: the schemas are only advertised for Matrix runs, but
      // never execute a matrix tool for a run that did not opt in.
      if (!matrixToolsEnabled) {
        return { ok: false, error: "Matrix tools are not available in this session." };
      }
      const { executeMatrixTool } = await import("@/lib/matrix/matrix-tool");
      const res = await executeMatrixTool(toolName, args);
      return {
        ok: res.ok,
        result: res.result,
        error: res.error,
        stdout: res.ok ? `matrix tool ${toolName} ok` : `${toolName}: ${res.error ?? "failed"}`,
      };
    }
    // ── Persona memory tools ───────────────────────────────────────────────
    // Server-side dispatch: resolves the persona from the session ID and
    // operates on its permanent/ or temporary/ memory directory. Only available
    // when the session belongs to a persona (see personas.ts).
    case "persona_memory_read":
    case "persona_memory_write":
    case "persona_memory_list":
    case "persona_memory_delete":
    case "persona_storage_read":
    case "persona_storage_write":
    case "persona_storage_list":
    case "persona_storage_delete": {
      const { executePersonaMemoryTool } = await import("@/lib/matrix/persona-memory");
      const res = await executePersonaMemoryTool(sessionId, toolName, args);
      return {
        ok: res.ok,
        result: res.result,
        error: res.error,
        stdout: res.ok ? `persona memory ${toolName} ok` : `${toolName}: ${res.error ?? "failed"}`,
      };
    }
    default:
      return { ok: false, error: `Unknown tool: ${toolName}` };
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Run a kimi_pptd action (check | convert | screenshot), streaming stdout/stderr
 * to the UI in real time when a stream context is available (mirroring how
 * `ipython` is streamed), otherwise falling back to a single-shot call. Either
 * way the returned result keeps the full stdout/stderr — the sandbox route
 * returns a structured result (HTTP 200) even on a non-zero exit so the
 * checker/render logs are never swallowed by an error envelope.
 */
async function runPptxAction(
  sessionId: string,
  action: "check" | "convert" | "screenshot",
  params: { input_path: string; output_path?: string; pages?: string },
  streamCtx?: { sendEvent: (event: AgentSseEvent) => void; toolCallId: string },
): Promise<{ result: import("@/lib/agent/sandbox").SandboxPptxRunResult; streamed: boolean }> {
  if (streamCtx) {
    let accStdout = "";
    let accStderr = "";
    const res = await sandboxPptxRunStream(sessionId, action, params, (stream, text) => {
      if (stream === "stdout") accStdout += text;
      else accStderr += text;
      streamCtx.sendEvent({
        type: "tool_output",
        data: { toolCallId: streamCtx.toolCallId, output: text },
      });
    });
    // Keep full captures available so the tool result fed back to the model is
    // non-empty on silent runs (the model needs the report even when the live
    // streamed chunks were terse).
    return {
      result: {
        ...res,
        stdout: res.stdout || accStdout,
        stderr: res.stderr || accStderr,
      },
      streamed: true,
    };
  }
  return { result: await sandboxPptxRun(sessionId, action, params), streamed: false };
}

/**
 * Surface PPTD preflight findings (relative image paths that resolve against
 * the wrong base, missing assets, unbundled fonts) next to the tool output so
 * the model fixes them before delivering, instead of debugging a later
 * checker/render failure.
 */
function formatPptxPreflight(res: import("@/lib/agent/sandbox").SandboxPptxRunResult): string {
  const pre = res.preflight;
  if (!pre || pre.error) return "";
  const lines: string[] = [];
  for (const w of pre.path_warnings ?? []) lines.push(`path: ${w}`);
  for (const w of pre.missing_assets ?? []) lines.push(`missing asset: ${w}`);
  for (const w of pre.font_warnings ?? []) lines.push(`font: ${w}`);
  if (typeof pre.renderer_fonts === "number" && pre.renderer_fonts === 0) {
    lines.push(
      "renderer fonts: no PPTD runtime fonts are linked into this session (system fonts still apply); a deck using a bundled family may render substituted.",
    );
  }
  if (lines.length === 0) return "";
  const shown = lines.slice(0, 12);
  const more = lines.length > shown.length ? `\n…and ${lines.length - shown.length} more` : "";
  return `\n\nPreflight warnings (fix before delivery):\n- ${shown.join("\n- ")}${more}`;
}

function shellEscape(arg: string): string {
  if (arg === "") return "''";
  return `'${arg.replace(/'/g, "'\\''")}'`;
}
