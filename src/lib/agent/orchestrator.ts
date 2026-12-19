/**
 * Agent Orchestrator
 *
 * Manages the ReAct loop for agent execution:
 *   1. Receives user message + session context
 *   2. Streams progress via SSE controller
 *   3. Calls LLM with tool definitions
 *   4. Executes tools via the Docker sandbox
 *   5. Persists tool calls & artifacts to the database
 */

import type { ChatCompletionMessageParam } from "openai/resources/chat/completions/completions";

import type { MessageSegment, ReasoningEffort } from "@/lib/chat-types";
import { env } from "@/lib/env";
import { getAppSettings, reloadAppSettings } from "@/lib/app-settings";
import {
  createWithZdrFallback,
  hasModelBehavior,
  isModelAllowedForViewer,
  isStreamOptionsUnsupportedError,
  lookupCachedModel,
  normalizeDefaultModel,
  reloadProviders,
  requireProviderForModel,
  resolveApiModelId,
  resolveReasoningEffort,
  resolveWireFormatForModel,
} from "@/lib/providers";
import { providerSessionHeaders } from "@/lib/providers/session";
import { prisma } from "@/lib/prisma";
import { consumeGracefulStop } from "./runner-store";
import {
  appendLiveContent,
  appendLiveReasoning,
  beginLiveRun,
  endLiveRun,
  flushLiveSegments,
  markLiveToolStarted,
  truncateLiveContent,
  truncateLiveReasoning,
} from "./live-state";
import {
  AgentArtifactKind,
  AgentSseEvent,
  AgentSessionStatus,
  AgentToolCallStatus,
} from "./types";
import { parseToolArgs } from "./parse-args";
import { beginQuestion, cancelQuestion } from "./ask-user";
import { parallelToolConcurrency, supportsParallelToolCalls } from "./model-capabilities";
import { SKILL_EXTENSIONS, buildSystemPrompt, getAgentToolSchemas, OCR_TASKS } from "./tool-schemas";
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
  WEB_FETCH_MAX_OUTPUT_CHARS,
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
  type SandboxFileEntry,
  sandboxFileDelete,
  sandboxFileList,
  sandboxFileRead,
  sandboxFileWrite,
  sandboxFileMove,
  sandboxFileInfo,
  sandboxFileEdit,
  sandboxFileSearch,
  sandboxShellSession,
  sandboxHealthCheck,
} from "./sandbox";

// ── Orchestrator ─────────────────────────────────────────────────────────────

export type SseController = {
  enqueue: (data: string) => void;
  close: () => void;
};

// Default context budget (TOKENS) used when the provider catalog does not
// report a model's context window. The old fallback was 80k *characters*
// (~20k tokens), which made compaction fire every few tool rounds on models
// with 128k+ windows and shredded evidence into 200-char fragments — the
// "agent forgot what it already did" failure mode. Override per deployment
// with AGENT_DEFAULT_CONTEXT_TOKENS; never go below 16k.
const DEFAULT_CONTEXT_TOKENS =
  Number(process.env.AGENT_DEFAULT_CONTEXT_TOKENS) > 0
    ? Math.max(16_000, Number(process.env.AGENT_DEFAULT_CONTEXT_TOKENS))
    : 256_000;

const MAX_ITERATIONS =
  Number(process.env.AGENT_MAX_ITERATIONS) > 0 ? Number(process.env.AGENT_MAX_ITERATIONS) : 250;

const MAX_TOOL_RESULT_CHARS = 16_000;

// Larger cap for tools whose primary payload is a file/code/document body the
// agent genuinely needs to read in full (file_read, generic_read, code files).
// 16k was too small for real source/templates (e.g. skills/docx Example.cs is
// ~36k chars) — the agent kept getting mid-file truncation and then tried to
// work around it with `grep` (which the shell policy blocks for /app/skills).
// The model context can absorb this: text is cheap relative to image/media
// tool results, and the conversation compactor (COMPACT_KEEP_ROUNDS) still
// reclaims older rounds.
const MAX_FILE_TOOL_RESULT_CHARS = 80_000;

// web_fetch can legitimately return up to WEB_FETCH_MAX_OUTPUT_CHARS of page
// text when the agent opts in via `max_chars`. Give the fed-back tool result
// headroom over the file-tool cap so an explicit large fetch is not silently
// re-truncated here (the cap includes JSON wrapper + truncation-marker slack).
const MAX_WEB_FETCH_TOOL_RESULT_CHARS = WEB_FETCH_MAX_OUTPUT_CHARS + 40_000;

// Cap on how many recent full tool-call rounds are kept verbatim after a
// compaction pass. Older rounds are reduced to a digest. 15 keeps a full
// research/verification arc available so the model doesn't rebuild state.
const COMPACT_KEEP_ROUNDS =
  Number(process.env.AGENT_COMPACT_KEEP_ROUNDS) > 0
    ? Number(process.env.AGENT_COMPACT_KEEP_ROUNDS)
    : 15;

// Character budgets for the compaction digests. Tool output keeps a head+tail
// slice so identifiers/effect sizes at either end survive; user instructions and
// assistant reasoning (which carries the plan) are preserved at full length.
const COMPACT_TOOL_DIGEST_CHARS = 600;
const COMPACT_USER_DIGEST_CHARS = 2_000;
const COMPACT_ASSISTANT_DIGEST_CHARS = 2_000;

// Persist the working plan snapshot at most every N seconds (plan.md can be
// rewritten by the model several times per minute; avoid hammering the DB).
const PLAN_SNAPSHOT_INTERVAL_MS = 5_000;

let toolCallIdSeq = 0;

const MAX_SEND_EMAIL_PER_SESSION = 5;
const MAX_SEND_EMAIL_TRACKED_SESSIONS = 1000;
const sendEmailCountBySession = new Map<string, number>();

/** Matches JSON-parse error signatures thrown or echoed back by LLM
 *  providers/gateways when the model emits malformed tool-call arguments,
 *  e.g. `Expecting ',' delimiter: line 1 column 843 (char 842)` (Python's
 *  json module) or `Unexpected token ... in JSON` (V8). These are surfaced
 *  by the gateway instead of the tool call, so without recovery the agent
 *  silently stops mid-task. */
const JSON_PARSE_ERROR_RE =
  /(?:Expecting\b|Unexpected token|JSONDecodeError|Failed to parse|invalid json|SyntaxError: JSON|Expecting property name enclosed in double quotes|Expecting value: line)/i;

/** Build the guidance note fed back to the model when its last tool-call
 *  arguments were rejected as malformed JSON by the provider gateway, so it
 *  can recover on the next iteration (e.g. by writing the payload to a file
 *  and passing the path instead of a huge inline argument). */
function malformedArgsGuidance(rawError: string): string {
  const detail = rawError.slice(0, 300);
  return (
    `[Tool call rejected] The previous tool call could not be sent because its ` +
    `arguments were not valid JSON (${detail}). This happens when large or ` +
    `complex arguments (e.g. inline \`sections\` for docx_template_fill) contain ` +
    `unescaped characters or stray quotes.\n` +
    `Recover by simplifying the arguments: for any tool that accepts a path variant ` +
    `(such as docx_template_fill's \`sections_path\`), write the data to a file first ` +
    `with file_write, then pass the file path. Do NOT re-emit the same oversized inline ` +
    `argument. Retry the intended tool now with corrected, file-path-based arguments.`
  );
}

/**
 * Streaming splitter that detects "thinking" tags the model sometimes wraps
 * its private reasoning in — `<thinking>…</thinking>`, `<thought>`,
 * `<reasoning>`, `<reflection>`, `<analysis>`, `<inner_thought>`,
 * `<reasoning_content>`, `<scratchpad>` — and reroutes the wrapped text to
 * the reasoning channel (without the tags) instead of letting it leak into
 * visible content.
 *
 * It is streaming-safe: an opening or closing tag split across deltas is
 * held back until enough text arrives to decide.
 */
class ThinkingSplitter {
  private buf = "";
  private inThinking = false;
  private openTag = "";

  constructor(
    private onContent: (text: string) => void,
    private onReasoning: (text: string) => void,
  ) {}

  private static OPEN_TAG_RE =
    /<(thinking|thought|think|reasoning|reflection|analysis|inner_thought|reasoning_content|scratchpad)\b[^>]*>/i;

  push(text: string): void {
    this.buf += text;
    this.drain();
  }

  flush(): void {
    if (this.inThinking) {
      // Unterminated thinking block — keep its content as reasoning.
      if (this.buf) this.onReasoning(this.buf);
    } else if (this.buf) {
      this.onContent(this.buf);
    }
    this.buf = "";
    this.inThinking = false;
    this.openTag = "";
  }

  private drain(): void {
    while (this.buf) {
      if (this.inThinking) {
        // Look for the matching closing tag.
        const closeRe = new RegExp(`</${this.openTag}\\s*>`, "i");
        const m = this.buf.match(closeRe);
        if (m && m.index !== undefined) {
          const inner = this.buf.slice(0, m.index);
          if (inner) this.onReasoning(inner);
          this.buf = this.buf.slice(m.index + m[0].length);
          this.inThinking = false;
          this.openTag = "";
          continue;
        }
        // No close tag yet. Hold back a small suffix that might be the start
        // of `</thinking>` so we don't emit it as reasoning prematurely.
        if (this.buf.length > 12) {
          const safe = this.buf.length - 12;
          this.onReasoning(this.buf.slice(0, safe));
          this.buf = this.buf.slice(safe);
        }
        return;
      }
      // Not in a thinking block: scan for an opening tag.
      const m = this.buf.match(ThinkingSplitter.OPEN_TAG_RE);
      if (m && m.index !== undefined) {
        if (m.index > 0) this.onContent(this.buf.slice(0, m.index));
        this.buf = this.buf.slice(m.index + m[0].length);
        this.inThinking = true;
        this.openTag = m[1]!.toLowerCase();
        continue;
      }
      // No full opening tag found. The tail of `buf` might be a partial tag
      // (`<thi…`) that could become a thinking tag once more deltas arrive.
      // Hold back from the last `<` (within a reasonable window) and emit the
      // safe prefix as content.
      const lt = this.buf.lastIndexOf("<");
      if (lt >= 0 && lt > this.buf.length - 24) {
        if (lt > 0) {
          this.onContent(this.buf.slice(0, lt));
          this.buf = this.buf.slice(lt);
        }
        return; // wait for more
      }
      this.onContent(this.buf);
      this.buf = "";
    }
  }
}

/**
 * Streaming splitter that handles models (e.g. Neuralwatt's Kimi reasoning
 * variants) which wrap their private reasoning in *invisible sentinel*
 * characters rather than readable XML tags. Such sentinels are control,
 * format, private-use, tag, or "special" code points that never appear in
 * normal prose. A run of them acts as a toggle boundary between reasoning and
 * visible content.
 *
 * It is conservative: it only "arms" when the turn *leads* with a sentinel
 * (within the first few characters), which is exactly the leak signature. A
 * clean answer that merely contains a stray invisible character somewhere in
 * the middle never arms, so it is passed through untouched. Variation
 * selectors, zero-width joiners and whitespace are excluded so ordinary text
 * and emoji are never mistaken for sentinels.
 *
 * Streaming-safe: a trailing lone high surrogate (the first half of an astral
 * sentinel split across deltas) is held back. A pathological run without a
 * closing sentinel trips a desync guard so the rest is flushed as content
 * rather than swallowing the entire answer into reasoning.
 */
class SentinelThinkingSplitter {
  private buf = "";
  private inThinking = false;
  private armed = false;
  private decided = false;
  private desynced = false;
  private blockLen = 0;
  private static readonly HEAD = 4;
  private static readonly MAX_BLOCK = 8000;

  constructor(
    private onContent: (text: string) => void,
    private onReasoning: (text: string) => void,
  ) {}

  push(text: string): void {
    if (this.buf.length === 0 && this.decided && !this.armed) {
      this.onContent(text);
      return;
    }
    this.buf += text;
    this.drain();
  }

  flush(): void {
    if (!this.buf) return;
    if (this.decided && !this.armed) {
      this.onContent(this.buf);
    } else if (this.inThinking && this.armed && !this.desynced) {
      this.onReasoning(this.buf);
    } else {
      this.onContent(this.buf);
    }
    this.buf = "";
  }

  private drain(): void {
    while (this.buf) {
      if (!this.decided) {
        const idx = SentinelThinkingSplitter.nextSentinelIndex(this.buf);
        if (idx === -1) {
          if (this.buf.length <= SentinelThinkingSplitter.HEAD) return; // wait
          this.decided = true;
          this.armed = false;
          this.onContent(this.buf);
          this.buf = "";
          return;
        }
        if (idx > SentinelThinkingSplitter.HEAD) {
          this.decided = true;
          this.armed = false;
          this.onContent(this.buf);
          this.buf = "";
          return;
        }
        if (idx > 0) {
          this.onContent(this.buf.slice(0, idx));
          this.buf = this.buf.slice(idx);
        }
        this.decided = true;
        this.armed = true;
      }

      const idx = SentinelThinkingSplitter.nextSentinelIndex(this.buf);
      if (idx === -1) {
        this.emitHold();
        return;
      }
      if (idx > 0) {
        this.emit(this.buf.slice(0, idx));
        this.buf = this.buf.slice(idx);
      }
      const consumed = SentinelThinkingSplitter.consumeSentinelRun(this.buf);
      this.buf = this.buf.slice(consumed);
      if (!this.desynced && this.armed) {
        this.inThinking = !this.inThinking;
        this.blockLen = 0;
      }
    }
  }

  private emitHold(): void {
    let safe = this.buf.length;
    const last = this.buf.charCodeAt(safe - 1);
    if (last >= 0xd800 && last <= 0xdbff) safe -= 1;
    if (safe > 0) this.emit(this.buf.slice(0, safe));
    this.buf = this.buf.slice(safe);
  }

  private emit(text: string): void {
    if (!text) return;
    if (this.inThinking && this.armed && !this.desynced) {
      this.onReasoning(text);
      this.blockLen += text.length;
      if (this.blockLen > SentinelThinkingSplitter.MAX_BLOCK) this.desynced = true;
    } else {
      this.onContent(text);
    }
  }

  private static nextSentinelIndex(s: string): number {
    for (let i = 0; i < s.length; ) {
      const cp = s.codePointAt(i)!;
      if (SentinelThinkingSplitter.isSentinel(cp)) return i;
      i += cp > 0xffff ? 2 : 1;
    }
    return -1;
  }

  private static consumeSentinelRun(s: string): number {
    let i = 0;
    while (i < s.length) {
      const cp = s.codePointAt(i)!;
      if (!SentinelThinkingSplitter.isSentinel(cp)) break;
      i += cp > 0xffff ? 2 : 1;
    }
    return i;
  }

  private static isSentinel(cp: number): boolean {
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x20) return false;
    if (cp === 0x200c || cp === 0x200d) return false;
    if (cp >= 0xfe00 && cp <= 0xfe0f) return false;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return true;
    if (cp >= 0x200b && cp <= 0x200f) return true;
    if (cp >= 0x2060 && cp <= 0x2069) return true;
    if (cp === 0xfeff) return true;
    if (cp >= 0xe000 && cp <= 0xf8ff) return true;
    if (cp >= 0xf0000 && cp <= 0xffffd) return true;
    if (cp >= 0x100000 && cp <= 0x10fffd) return true;
    if (cp === 0xe0001 || (cp >= 0xe0020 && cp <= 0xe007f)) return true;
    if (cp >= 0xfff9 && cp <= 0xfffb) return true;
    return false;
  }
}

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

/**
 * Closing message for a run that ended without prose (tool-call limit, budget,
 * abort, or a model that returned no text). An empty assistant turn looks like
 * a crash and hides the deliverables, so always say what happened and where the
 * files are.
 */
async function buildNoAnswerSummary(
  sessionId: string,
  toolCallsCount: number,
  reason?: string | null,
): Promise<string> {
  let names: string[] = [];
  try {
    const rows = await prisma.agentArtifact.findMany({
      where: { sessionId },
      orderBy: { createdAt: "asc" },
      select: { fileName: true },
    });
    names = rows.map((r) => r.fileName);
  } catch {
    // Best-effort only.
  }
  return [
    "",
    "",
    `[Run ended without a written final answer${reason ? ` — ${reason}` : ""}.]`,
    `Tool calls executed: ${toolCallsCount}.`,
    names.length
      ? `Files produced: ${names.join(", ")}`
      : "No files were produced.",
    "Send a follow-up message to continue from here if the task is incomplete.",
  ].join("\n");
}

/** Coerce a possibly-undefined/messy numeric usage field, defaulting to 0. */
function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Rough token estimate (~4 chars/token) used for context-budget checks. */
function estimateTokens(messages: ChatCompletionMessageParam[]): number {
  let chars = 0;
  for (const m of messages) {
    if (typeof m.content === "string") {
      chars += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (typeof part === "object" && part !== null && "text" in part) {
          chars += String((part as { text?: string }).text ?? "").length;
        }
      }
    }
    if ("tool_calls" in m && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls as Array<{ function?: { arguments?: string } }>) {
        chars += (tc.function?.arguments ?? "").length;
      }
    }
  }
  return Math.ceil(chars / 4);
}

/** Extract the `Status:` line from a plan.md (falls back to the last line). */
export function extractPlanStatus(plan: string): string {
  if (!plan) return "";
  for (const line of plan.split(/\r?\n/)) {
    const m = line.match(/^\s*Status:\s*(.*)$/i);
    if (m && m[1].trim()) return m[1].trim().slice(0, 200);
  }
  const lines = plan.split(/\r?\n/).filter((l) => l.trim());
  return lines.length > 0 ? lines[lines.length - 1]!.trim().slice(0, 200) : "";
}

/**
 * Read temp/plan.md + temp/notes.md from the sandbox, tolerantly (they may
 * not exist yet on the first run of a session). Returns the trimmed contents.
 */
async function readPlanAndNotes(sessionId: string): Promise<{ plan: string; notes: string }> {
  let plan = "";
  let notes = "";
  try {
    const res = await sandboxFileRead(sessionId, "temp/plan.md", "utf8");
    plan = (res.content ?? "").slice(0, 12_000);
  } catch {
    /* no plan yet */
  }
  try {
    const res = await sandboxFileRead(sessionId, "temp/notes.md", "utf8");
    notes = (res.content ?? "").slice(0, 16_000);
  } catch {
    /* no notes yet */
  }
  return { plan, notes };
}

/**
 * Persist the working-plan snapshot + last step onto the session row.
 * Best-effort + throttled (the model can rewrite plan.md several times a
 * minute; we only write to the DB when the content changed and enough time
 * has passed since the last write).
 */
function makePlanPersister(sessionId: string) {
  let lastPersisted = "";
  let lastPersistAt = 0;
  return async (plan: string, step: string) => {
    if (plan === lastPersisted && step === extractPlanStatus(plan)) return;
    const now = Date.now();
    if (now - lastPersistAt < PLAN_SNAPSHOT_INTERVAL_MS) return;
    lastPersistAt = now;
    const snapshot = plan.slice(0, 12_000);
    lastPersisted = snapshot;
    try {
      await prisma.agentSession.update({
        where: { id: sessionId },
        data: { planSnapshot: snapshot || null, lastStep: step.slice(0, 300) || null },
      });
    } catch {
      // Best-effort: a transient DB error must not abort the run.
    }
  };
}

/**
 * Head+tail slice used by the compaction digests. Keeping both ends preserves
 * the identifiers/PII/effect sizes that usually sit at the start of a tool
 * payload and the conclusions that usually sit at the end, instead of the old
 * "first 160 chars" slice that destroyed the evidence the model needed.
 */
function digestText(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const head = Math.ceil(budget * 0.7);
  const tail = Math.max(0, budget - head);
  return `${text.slice(0, head)} …[${text.length - budget} chars omitted]… ${text.slice(-tail)}`;
}

/**
 * Choose the system messages that must survive compaction. The base prompt is
 * always kept; of the mid-run notices only the LAST plan update and the LAST
 * repetition warning are kept, so repeated updates cannot grow the context
 * without bound.
 */
function selectDurableSystemMessages(
  messages: ChatCompletionMessageParam[],
): ChatCompletionMessageParam[] {
  const systems = messages.filter((m) => m.role === "system");
  if (systems.length <= 1) return systems;
  const [base, ...rest] = systems;
  let lastPlan: ChatCompletionMessageParam | null = null;
  let lastRepetition: ChatCompletionMessageParam | null = null;
  const others: ChatCompletionMessageParam[] = [];
  for (const m of rest) {
    const text = typeof m.content === "string" ? m.content : "";
    if (text.startsWith("[Working plan updated")) lastPlan = m;
    else if (text.startsWith("[Repetition check]")) lastRepetition = m;
    else others.push(m);
  }
  const out: ChatCompletionMessageParam[] = [base, ...others];
  if (lastPlan) out.push(lastPlan);
  if (lastRepetition) out.push(lastRepetition);
  return out;
}

/**
 * Compact the working conversation: when the message list (system prompt +
 * turns + tool history) is approaching the model's ACTUAL context window,
 * replace the oldest full tool-call rounds with a compact digest so the most
 * recent rounds stay verbatim. Unlike summarizeOldMessages this never drops
 * user/assistant turns; it only compresses tool-call → tool-result pairs,
 * which are the bulk of the growth.
 *
 * The trigger threshold is derived from the model's real context length
 * (already resolved by the caller): we compact once the working conversation
 * reaches ~80% of the model's window, leaving headroom for the current turn's
 * output + tool schemas. When the context length is unknown this pass is
 * skipped; summarizeOldMessages then applies the default token budget.
 */
export function compactToolHistory(
  messages: ChatCompletionMessageParam[],
  modelContextLength?: number,
): ChatCompletionMessageParam[] {
  // This pass only runs when the model's window is known; summarizeOldMessages
  // (which now uses a sane default budget) protects runs on models whose
  // context length the catalog does not report.
  if (!modelContextLength || modelContextLength <= 0) return messages;
  // ~20% headroom for the new turn's output + tool schemas, mirroring how
  // summarizeOldMessages computes its own threshold.
  const thresholdTokens = Math.floor(modelContextLength * 0.8);
  const total = estimateTokens(messages);
  if (total <= thresholdTokens) return messages;

  // Group into units: an assistant(tool_calls) message plus its following
  // tool replies form one round; everything else is its own unit.
  const units: ChatCompletionMessageParam[][] = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (m.role === "assistant" && "tool_calls" in m && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      let j = i + 1;
      while (j < messages.length && messages[j].role === "tool") j++;
      units.push(messages.slice(i, j));
      i = j;
    } else {
      units.push([m]);
      i++;
    }
  }

  // Walk from the end collecting the most recent rounds verbatim.
  const kept: ChatCompletionMessageParam[][] = [];
  let keptCount = 0;
  let idx = units.length;
  while (idx > 0 && keptCount < COMPACT_KEEP_ROUNDS) {
    const unit = units[idx - 1]!;
    const isRound = unit[0]?.role === "assistant" && "tool_calls" in unit[0]! && (unit[0] as { tool_calls?: unknown[] }).tool_calls?.length;
    if (isRound) keptCount++;
    kept.unshift(unit);
    idx--;
  }

  // Everything before `idx` is a compressible prefix; only compress if it
  // actually contains tool rounds (keeps a single huge user message intact).
  const prefix = units.slice(0, idx).flat();
  const hasRounds = prefix.some((m) => m.role === "tool" || (m.role === "assistant" && "tool_calls" in m && (m as { tool_calls?: unknown[] }).tool_calls?.length));
  if (!hasRounds) return messages;

  // Preserve the LAST user turn in the prefix verbatim (usually the active
  // instruction); only digest tool rounds and their surrounding noise.
  let lastUserMsg: ChatCompletionMessageParam | null = null;
  for (let u = prefix.length - 1; u >= 0; u--) {
    if (prefix[u]!.role === "user") {
      lastUserMsg = prefix[u]!;
      break;
    }
  }

  const digest: string[] = [];
  for (const m of prefix) {
    if (m === lastUserMsg) continue; // kept verbatim below
    if (m.role === "user") {
      const text = typeof m.content === "string" ? m.content : "";
      digest.push(`user: ${digestText(text, COMPACT_USER_DIGEST_CHARS)}`);
    } else if (m.role === "assistant") {
      const tcs = (m as { tool_calls?: Array<{ function?: { name?: string } }> }).tool_calls ?? [];
      const text = typeof m.content === "string" ? m.content : "";
      const calls = tcs.length > 0 ? ` [called: ${tcs.map((t) => t.function?.name ?? "?").join(", ")}]` : "";
      digest.push(`assistant:${calls} ${digestText(text, COMPACT_ASSISTANT_DIGEST_CHARS)}`);
    } else if (m.role === "tool") {
      const content = typeof m.content === "string" ? m.content : "";
      digest.push(`result: ${digestText(content, COMPACT_TOOL_DIGEST_CHARS)}`);
    }
  }

  const result: ChatCompletionMessageParam[] = [];
  // Keep the system prompt(s) at the front. Compaction only collapses the
  // tool-round noise in the middle; dropping the system prompt would remove
  // the workspace rules, persona and safety instructions for the rest of the run.
  result.push(...selectDurableSystemMessages(messages));
  result.push({
    role: "user",
    content:
      `[Earlier tool activity compacted — the details are no longer needed verbatim; ` +
      `summary of what happened before the recent steps:]\n${digest.join("\n")}`,
  });
  if (lastUserMsg) {
    // The user's original instruction(s) are replayed verbatim after the digest
    // so nothing the operator asked for is lost to compaction.
    result.push(lastUserMsg);
  }
  result.push(...kept.flat());
  return result;
}

export function summarizeOldMessages(
  messages: ChatCompletionMessageParam[],
  modelContextLength?: number,
): ChatCompletionMessageParam[] {
  // Trigger on a TOKEN estimate against the model's real window (or a sane
  // default when the catalog does not report one). The previous fallback was
  // 80k characters — only ~20k tokens — which compacted every few tool rounds
  // on a 128k-window model and broke the agent's memory of its own work.
  const effectiveTokens =
    modelContextLength && modelContextLength > 0 ? modelContextLength : DEFAULT_CONTEXT_TOKENS;
  const headroom = Math.floor(effectiveTokens * 0.8);
  if (estimateTokens(messages) <= headroom) return messages;

  // Keep the base prompt + the latest durable notices (updated plan, repetition
  // warning). Dropping them on compaction would lose the agent's plan — the
  // exact failure this compaction rewrite fixes.
  const systemMsgs = selectDurableSystemMessages(messages);
  const nonSystem = messages.filter((m) => m.role !== "system");

  // Group messages into indivisible units so a truncation cut never falls
  // between an assistant(`tool_calls`) message and its following `tool`
  // replies. An assistant with tool_calls plus all immediately-following tool
  // messages form a single unit; every other message is a unit on its own.
  const units: ChatCompletionMessageParam[][] = [];
  let i = 0;
  while (i < nonSystem.length) {
    const m = nonSystem[i];
    if (m.role === "assistant" && "tool_calls" in m && Array.isArray(m.tool_calls)) {
      let j = i + 1;
      while (j < nonSystem.length && nonSystem[j].role === "tool") j++;
      units.push(nonSystem.slice(i, j));
      i = j;
    } else {
      units.push([m]);
      i++;
    }
  }

  // Keep a reasonable tail; for small contexts keep fewer messages so the
  // trimmed context has room to fit. Walk units from the end, accumulating
  // whole units until we have >= recentCount messages; `old` is everything
  // strictly before the first kept unit.
  const recentCount = effectiveTokens < 16_000 ? 6 : 12;
  const recent: ChatCompletionMessageParam[] = [];
  let keptMsgs = 0;
  let firstKeptUnit = units.length;
  for (let u = units.length - 1; u >= 0 && keptMsgs < recentCount; u--) {
    recent.unshift(...units[u]);
    keptMsgs += units[u].length;
    firstKeptUnit = u;
  }
  const old = units.slice(0, firstKeptUnit).flat();

  if (old.length === 0) return messages;

  const summaryParts: string[] = [];
  for (const m of old) {
    const content = typeof m.content === "string" ? m.content : "";
    if (m.role === "tool") {
      summaryParts.push(`tool result: ${digestText(content, COMPACT_TOOL_DIGEST_CHARS)}`);
    } else if (m.role === "user") {
      summaryParts.push(`user: ${digestText(content, COMPACT_USER_DIGEST_CHARS)}`);
    } else if (m.role === "assistant") {
      const tcs = (m as { tool_calls?: Array<{ function?: { name?: string } }> }).tool_calls ?? [];
      const calls = tcs.length > 0 ? ` [called: ${tcs.map((t) => t.function?.name ?? "?").join(", ")}]` : "";
      summaryParts.push(`assistant:${calls} ${digestText(content, COMPACT_ASSISTANT_DIGEST_CHARS)}`);
    } else {
      summaryParts.push(`${m.role}: ${digestText(content, COMPACT_ASSISTANT_DIGEST_CHARS)}`);
    }
  }

  const summaryContent =
    `[Earlier conversation summarized]\n` +
    `(This is a digest; the persisted plan and session notes above remain authoritative.)\n` +
    summaryParts.join("\n");

  const result: ChatCompletionMessageParam[] = [...systemMsgs];
  result.push({ role: "user", content: summaryContent });
  result.push({ role: "assistant", content: "Understood. I will continue from where we left off." });
  result.push(...recent);
  return result;
}

export async function runAgentExecution(input: {
  sessionId: string;
  userMessage: string;
  priorConversation: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  model: string;
  sendEvent: (event: AgentSseEvent) => void;
  signal?: AbortSignal;
  reasoningEffort?: ReasoningEffort;
  modelContextLength?: number;
  taskSource?: "mobile" | "email" | "desktop";
  /** Extra persona/instructions from a user-defined Custom Agent, applied on
   *  top of the base agent system prompt. The agent path previously ignored
   *  the bound custom agent's system prompt entirely. */
  customAgentInstructions?: string;
  /** Additional tool schemas to inject (e.g. persona memory tools). */
  extraToolSchemas?: import("openai/resources/chat/completions/completions").ChatCompletionTool[];
  /** Extra section appended to the system prompt (e.g. persona memory tool docs). */
  extraPromptSection?: string;
  /** Opt the run into the Matrix transport tools. Only Matrix agent/persona
   *  runs set this; ordinary web/mobile/email/desktop runs must NOT, so they
   *  can never read the shared Matrix rooms/history or scheduled-task store. */
  matrixToolsEnabled?: boolean;
  /** Opt the run into the character-card tools. Only Character agents set this;
   *  the card is private workspace data and the tools mutate it. */
  characterToolsEnabled?: boolean;
  /** Active Character card path (workspace-relative) used as the default target
   *  for character_* tools when the model omits `path`. */
  characterPath?: string | null;
  /** Viewer role for admin-only provider enforcement. Defaults to admin (system callers). */
  viewerIsAdmin?: boolean;
  /** Whether a human can answer ask_user in this run. Defaults to false: only
   *  the interactive web chat routes opt in, so headless mobile/email/Matrix
   *  runs can never block forever on a question. */
  allowUserQuestions?: boolean;
  /**
   * Conversation id sent to the provider as `x-session-id` (CommandCode
   * requires session affinity). Callers pass the chat id; when omitted the
   * agent session id is used, which is also stable per conversation.
   */
  providerSessionId?: string;
}): Promise<{
  content: string;
  reasoning?: string;
  reasoningSegments?: MessageSegment[];
  contentSegments?: MessageSegment[];
  toolCallsCount: number;
  /** Provider finish_reason for the final assistant turn (e.g. "length" = truncated). */
  finishReason?: string;
  usagePromptTokens?: number;
  usageCompletionTokens?: number;
  usageTotalTokens?: number;
  usageCachedTokens?: number;
  energyJoules?: number;
  energyKwh?: number;
  energyDurationSeconds?: number;
  providerModel?: string;
  ttftMs?: number;
  avgTokensPerSecond?: number;
  /** Wall-clock duration of the whole agent run (ms). */
  runDurationMs?: number;
}> {
  const { sessionId, userMessage, priorConversation, model: inputModel, sendEvent, signal, reasoningEffort, modelContextLength } = input;
  // Provider session affinity: reuse one id for every request in this
  // conversation. The chat id is preferred; the agent session id is a stable
  // fallback (one AgentSession per chat).
  const sessionHeaders = providerSessionHeaders(input.providerSessionId ?? sessionId);
  // Per-run opt-in for the Matrix transport tools. Default false: only the
  // Matrix agent/persona pipeline turns it on, so no ordinary agent session can
  // see the shared Matrix rooms/history or the scheduled-task store.
  const matrixToolsEnabled = input.matrixToolsEnabled === true;
  // Character tools are likewise per-run opt-in. Only the Character agent path
  // (agentMode === "character") enables them; everything else keeps the plain
  // tool list.
  const characterToolsEnabled = input.characterToolsEnabled === true;
  const characterPath = input.characterPath ?? null;
  // ask_user needs a live human. Only the interactive web chat routes set this.
  const allowUserQuestions = input.allowUserQuestions === true;

  // Pick up admin settings changes (vision models) without a restart.
  await reloadAppSettings();
  // Provider edits (including the admin-only toggle) apply without a restart,
  // and the access check below must see the latest config.
  await reloadProviders();

  // Normalize at the routing boundary so a bare model id (stored in the DB
  // before normalization, or configured without its provider prefix) still
  // routes to the right provider. This also keeps downstream capability
  // lookups (behavior flags, reasoning_effort) consistent with the actual
  // provider.
  const model = normalizeDefaultModel(inputModel);
  if (input.viewerIsAdmin === false && !isModelAllowedForViewer(model, false)) {
    throw new Error(`Model "${model}" is not available to your account.`);
  }

  // Check sandbox availability before starting
  try {
    const sandboxOk = await sandboxHealthCheck();
    if (!sandboxOk) {
      await updateSessionStatus(sessionId, "error");
      sendEvent({ type: "status", data: { status: "error", step: "Sandbox is unavailable" } });
      return {
        content: "The agent sandbox is currently unavailable. Please try again later or use normal chat mode.",
        toolCallsCount: 0,
      };
    }
  } catch {
    // If health check itself fails, continue — execution will fail gracefully
  }

  // Update session status
  await updateSessionStatus(sessionId, "thinking");
  // Publish a live snapshot from the first token so a client that refreshes
  // mid-run can rebuild the assistant turn (see live-state.ts).
  beginLiveRun(sessionId);
  sendEvent({ type: "status", data: { status: "thinking", step: "Analyzing request and planning steps" } });

  // Restore persistent memory + working plan from the sandbox (survives
  // refreshes/restarts). The plan snapshot is re-emitted so a re-attached
  // client sees where the run left off; notes are injected into the prompt.
  const { plan: initialPlan, notes } = await readPlanAndNotes(sessionId);
  let existingPlan = initialPlan;
  const persistPlan = makePlanPersister(sessionId);
  if (existingPlan) {
    sendEvent({ type: "plan_update", data: { plan: existingPlan, step: extractPlanStatus(existingPlan) } });
  }

  // Auto-detect relevant skills from uploaded files
  const skillContent = new Map<string, string>();
  // Files present in upload/ when the run starts. Surfaced to the model
  // directly (below) so it does not need a round-trip file_list call to
  // discover that the user attached files.
  let uploadFiles: Awaited<ReturnType<typeof sandboxFileList>> = [];
  try {
    uploadFiles = await sandboxFileList(sessionId, "upload/");
    const neededSkills = new Set<string>();
    for (const file of uploadFiles) {
      const ext = file.name.includes(".") ? "." + file.name.split(".").pop()!.toLowerCase() : "";
      const skill = SKILL_EXTENSIONS[ext];
      if (skill) neededSkills.add(skill);
    }
    // Also check the user message for skill-relevant keywords
    const msgLower = userMessage.toLowerCase();
    if (msgLower.includes("docx") || msgLower.includes(".doc") || msgLower.includes("word") || msgLower.includes("protokoll") || msgLower.includes("protocol")) {
      neededSkills.add("docx");
    }
    if (msgLower.includes("pdf") || msgLower.includes("report")) {
      neededSkills.add("pdf");
    }
    if (
      msgLower.includes("ppt") ||
      msgLower.includes("pptx") ||
      msgLower.includes("pptd") ||
      msgLower.includes("powerpoint") ||
      msgLower.includes("presentation") ||
      msgLower.includes("slides") ||
      msgLower.includes("slide deck") ||
      msgLower.includes("folien")
    ) {
      neededSkills.add("pptx");
    }
    // Email skill: auto-load when the user asks to send/receive something by
    // email (DE + EN phrasings). Same keyword-trigger pattern as docx/pdf/pptx.
    if (
      msgLower.includes("email") ||
      msgLower.includes("mail") ||
      msgLower.includes("per mail") ||
      msgLower.includes("per email") ||
      msgLower.includes("schick mir") ||
      msgLower.includes("schicke mir") ||
      msgLower.includes("send") ||
      msgLower.includes("sende") ||
      msgLower.includes("per e-mail")
    ) {
      neededSkills.add("email");
    }
    for (const skill of neededSkills) {
      try {
        const res = await sandboxFileRead(sessionId, `/app/skills/${skill}/SKILL.md`, "utf8");
        if (res.content) skillContent.set(skill, res.content);
      } catch { /* skill file may not exist */ }
    }
  } catch { /* workspace may not have files yet */ }

  const systemPrompt = buildSystemPrompt(skillContent, {
    taskSource: input.taskSource,
    userProfile: await loadUserProfileSafe(input.sessionId),
    customAgentInstructions: input.customAgentInstructions,
    notes,
    plan: existingPlan,
    matrixToolsEnabled,
    userQuestionsEnabled: allowUserQuestions,
  }) + (input.extraPromptSection ? `\n\n${input.extraPromptSection}` : "");

  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: systemPrompt },
    ...priorConversation.map((m) => ({ role: m.role, content: m.content }) as ChatCompletionMessageParam),
  ];

  // Inject a manifest of the files currently in upload/ right before the user
  // message. Without this the model often does not realize it has files until
  // it calls file_list. Keep it compact (name/size/kind) so it's cheap on
  // context.
  if (uploadFiles.length > 0) {
    const lines = uploadFiles
      .filter((f) => !f.is_directory)
      .map((f) => {
        const kind = f.mime_type ? ` (${f.mime_type})` : "";
        const sizeKb = f.size > 0 ? `, ${(f.size / 1024).toFixed(f.size < 1024 * 10 ? 1 : 0)} KB` : "";
        return `- upload/${f.name}${sizeKb}${kind}`;
      });
    if (lines.length > 0) {
      const manifest =
        `The following file(s) were just placed in your workspace upload/ directory by the user for this request:\n${lines.join("\n")}\n` +
        `Use them directly with file_read / generic_read / ipython / image_analyze as appropriate. You do not need to call file_list first.`;
      messages.push({ role: "system", content: manifest });
    }
  }

  messages.push({ role: "user", content: userMessage });

  let finalContent = "";
  let finalReasoning = "";
  let toolCallsCount = 0;
  // Provider finish_reason for the final assistant turn. Used to detect
  // truncation ("length") so the client can offer "Continue generating".
  let lastFinishReason: string | undefined;
  const maxToolCalls = env.AGENT_MAX_TOOL_CALLS;
  // Aggregate token budget guard (B.4). 0 = unlimited.
  const tokenBudget = env.AGENT_MAX_TOKENS_PER_RUN;
  let budgetExceeded = false;
  // Why the loop ended, so a run that stops on a guard rail can still return a
  // readable closing message instead of a silent/partial narration.
  let endReason: string | null = null;
  let wrapUpNudged = false;
  let budgetNudged = false;

  // Real usage + energy totals from the provider (Neuralwatt reports them on
  // the final chunk of each streamed turn). Summed across every LLM turn in
  // the agent loop so the persisted message reflects the true cost of the
  // whole run — never guessed.
  let usagePromptTokens = 0;
  let usageCompletionTokens = 0;
  let usageTotalTokens = 0;
  let usageCachedTokens = 0;
  let energyJoules = 0;
  let energyKwh = 0;
  let energyDurationSeconds = 0;
  let providerModel: string | undefined;
  const runStartMs = Date.now();
  let ttftMs: number | undefined;
  let ttftEmitted = false;

  // Wall-clock run budget (seconds, 0 = unlimited). A deadline is persisted on
  // the session row so the poller can detect a runaway even if the
  // orchestrator died mid-run; the loop also enforces it at each tool
  // boundary.
  const maxRunMs = env.AGENT_MAX_RUN_SECONDS > 0 ? env.AGENT_MAX_RUN_SECONDS * 1000 : 0;
  const runDeadlineMs = maxRunMs > 0 ? runStartMs + maxRunMs : 0;
  if (runDeadlineMs > 0) {
    try {
      await prisma.agentSession.update({
        where: { id: sessionId },
        data: { runDeadlineAt: new Date(runDeadlineMs) },
      });
    } catch {
      // Best-effort — the in-loop deadline check still guards the run.
    }
    sendEvent({ type: "run_budget", data: { remainingMs: maxRunMs, totalMs: maxRunMs } });
  }

  // Guards recovery when the provider rejects a streamed tool call's JSON
  // arguments mid-session. We let the model retry with file-path-based args
  // rather than aborting the whole task, but cap retries to avoid an infinite
  // error loop.
  let consecutiveStreamErrors = 0;
  const MAX_CONSECUTIVE_STREAM_ERRORS = 3;

  // Ordered content/reasoning segments, indexed by the number of tool calls
  // that had already started when the segment was emitted. This is what lets
  // the UI render text/reasoning *between* tool calls in true emission order
  // (and survive a page refresh, since we persist these on the message).
  const contentSegments: MessageSegment[] = [];
  const reasoningSegments: MessageSegment[] = [];
  let currentContentSeg = "";
  let currentReasoningSeg = "";
  let startedToolCount = 0;

  // ── Duplicate-call cache (run scope) ─────────────────────────────────────
  // The agent repeatedly re-ran identical read-only calls (re-reading every
  // upload 9×, rebuilding the same helper). Cache read-only results for the
  // whole run and answer a repeat with the cached result plus a "do not
  // repeat" marker instead of re-executing (and re-dumping) it. File reads are
  // keyed by a write generation so a read after a write is never stale.
  const TOOL_RESULT_CACHE = new Map<string, { step: number; cappedResult: string }>();
  const MUTATING_TOOLS = new Set([
    "file_write", "file_edit", "file_delete", "file_move", "notes_append",
    "ipython", "shell", "shell_session", "pip_install",
    "pdf_from_html", "docx_to_pdf", "docx_create", "docx_build",
    "docx_template_fill", "xlsx_create", "pptx_render", "pptx_screenshot",
    "libreoffice_convert", "chart_create", "web_download",
    // Character edits rewrite the active card file.
    "character_apply",
  ]);
  const FILE_READ_TOOLS = new Set(["file_read", "file_list", "file_info", "search_files", "generic_read", "notes_read"]);
  const READ_CACHEABLE_TOOLS = new Set([...FILE_READ_TOOLS, "web_search", "web_fetch"]);
  let writeGeneration = 0;
  let cacheHitsThisRound = 0;
  const normalizeArgsKey = (args: Record<string, unknown>): string => {
    try {
      return JSON.stringify(Object.keys(args).sort().map((k) => [k, args[k]]));
    } catch {
      return String(Math.random());
    }
  };
  const flushSegments = () => {
    if (currentReasoningSeg.trim().length > 0) {
      reasoningSegments.push({ text: currentReasoningSeg, beforeToolIndex: startedToolCount });
    }
    if (currentContentSeg.trim().length > 0) {
      contentSegments.push({ text: currentContentSeg, beforeToolIndex: startedToolCount });
    }
    currentReasoningSeg = "";
    currentContentSeg = "";
    flushLiveSegments(sessionId);
  };

  /** Assemble the real provider usage/energy metadata for the persisted
   *  message and SSE `done` event. Numbers come straight from the provider's
   *  `usage`/`energy` blocks — never estimated. */
  const usageMeta = () => {
    const elapsedSec = (Date.now() - runStartMs) / 1000;
    const avgTokensPerSecond =
      usageCompletionTokens > 0 && elapsedSec > 0
        ? usageCompletionTokens / elapsedSec
        : undefined;
    return {
      usagePromptTokens: usagePromptTokens || undefined,
      usageCompletionTokens: usageCompletionTokens || undefined,
      usageTotalTokens: usageTotalTokens || undefined,
      usageCachedTokens: usageCachedTokens || undefined,
      energyJoules: energyJoules || undefined,
      energyKwh: energyKwh || undefined,
      energyDurationSeconds: energyDurationSeconds || undefined,
      providerModel,
      ttftMs,
      avgTokensPerSecond,
      runDurationMs: Date.now() - runStartMs,
    };
  };

  // Resolve the reasoning_effort capability once (the route may have already
  // warmed the catalog cache via resolveModelContextLength).
  const effectiveReasoningEffort = await resolveReasoningEffort(model, reasoningEffort);

  // Probe the local OCR engine once for the whole run so the tool list (and the
  // ocr_file description's activation banner) reflects current readiness.
  const ocrStatus = await getOcrStatus();
  const ocrActive = ocrStatus.active === true;
  // Same for the whisper engine (audio_analyze + video_analyze). Probed once per
  // run so a single turn doesn't repeatedly hit the sandbox, and the tool
  // descriptions reflect whether the engine is live or deactivated.
  const whisperStatus = await getWhisperStatus();
  const whisperActive = whisperStatus.active === true;
  const toolSchemas = [...getAgentToolSchemas(ocrActive, whisperActive, matrixToolsEnabled, characterToolsEnabled, allowUserQuestions), ...(input.extraToolSchemas ?? [])];

  for (let iteration = 0; iteration < MAX_ITERATIONS && toolCallsCount < maxToolCalls && !budgetExceeded; iteration++) {
    if (signal?.aborted) break;

    // Wrap-up nudge: a run that reaches the tool-call, iteration, or wall-clock
    // guard without a written answer looks like a silent failure. Tell the model
    // to stop exploring and write the final answer while it still can.
    const toolCallsLeft = maxToolCalls > 0 ? maxToolCalls - toolCallsCount : Number.POSITIVE_INFINITY;
    const iterationsLeft = MAX_ITERATIONS - iteration;
    if (
      !wrapUpNudged &&
      (toolCallsLeft <= Math.max(1, Math.ceil(maxToolCalls * 0.15)) ||
        iterationsLeft <= Math.max(1, Math.ceil(MAX_ITERATIONS * 0.15)))
    ) {
      wrapUpNudged = true;
      messages.push({
        role: "system",
        content:
          `[Wrap-up] You are close to this run's step limit (${toolCallsCount} tool calls, iteration ${iteration + 1} of ${MAX_ITERATIONS}). ` +
          `Stop exploring and write the final answer now: what you produced, where the files are, and any ` +
          `assumption or remaining issue. Do not start another long verification or polish loop.`,
      });
    }
    if (!budgetNudged && runDeadlineMs > 0 && runDeadlineMs - Date.now() <= 90_000) {
      budgetNudged = true;
      messages.push({
        role: "system",
        content:
          "[Wrap-up] Less than 90 seconds of run time remain. Finish the current step, then write the final answer with the deliverable paths.",
      });
    }
    // Wall-clock budget: stop at the next LLM turn boundary once the deadline
    // passed. Catches runs that produce few/no tokens (the token budget guard
    // below would never trip).
    if (runDeadlineMs > 0 && Date.now() >= runDeadlineMs) {
      budgetExceeded = true;
      flushSegments();
      const notice = "\n\n[Stopped: agent run time budget exceeded.]";
      finalContent += notice;
      currentContentSeg += notice;
      appendLiveContent(sessionId, notice);
      await updateSessionStatus(sessionId, "completed");
      sendEvent({ type: "status", data: { status: "completed", step: "Run time budget exceeded" } });
      break;
    }
    const accumulatedToolCalls: Array<{
      id: string;
      type: string;
      function: { name: string; arguments: string };
    }> = [];
    let currentToolCallIndex = -1;
    let contentBuffer = "";
    const finalContentStartLen = finalContent.length;
    const finalReasoningStartLen = finalReasoning.length;

    const trimmedMessages = summarizeOldMessages(messages, modelContextLength);
    // Compact old tool rounds only when they threaten the model's ACTUAL
    // context window (the route already resolved modelContextLength for this
    // model), not at an arbitrary fixed threshold.
    const compactedMessages = compactToolHistory(trimmedMessages, modelContextLength);
    const apiModel = resolveApiModelId(model);
    const provider = requireProviderForModel(model);
    const wireFormat = await resolveWireFormatForModel(model);
    const createOptions: Record<string, unknown> = {
      model: apiModel,
      messages: compactedMessages,
      tools: toolSchemas,
      tool_choice: "auto",
      parallel_tool_calls: supportsParallelToolCalls(model),
      stream: true,
      // Request a final usage-only chunk from OpenAI-spec providers so the
      // run's token/cost totals are real. Providers that reject it are retried
      // once without it below.
      stream_options: { include_usage: true },
    };
    if (effectiveReasoningEffort) {
      createOptions.reasoning_effort = effectiveReasoningEffort;
    }

    let response: AsyncIterable<unknown>;
    // Detects thinking-tag-wrapped reasoning (`<thinking>…</thinking>` etc.)
    // in the streamed content and reroutes it to the reasoning channel so it
    // doesn't appear as visible answer text.
    const onContent = (text: string) => {
      contentBuffer += text;
      finalContent += text;
      currentContentSeg += text;
      appendLiveContent(sessionId, text);
      sendEvent({ type: "content", data: { text } });
    };
    const onReasoning = (text: string) => {
      finalReasoning += text;
      currentReasoningSeg += text;
      appendLiveReasoning(sessionId, text);
      sendEvent({ type: "reasoning", data: { text } });
    };
    const thinker = new ThinkingSplitter(onContent, onReasoning);
    // Neuralwatt-type reasoning models (e.g. Kimi flex variants) sometimes wrap
    // their thinking in invisible sentinel characters that leak into the
    // content stream. When present, route the sentinel-delimited reasoning to
    // the reasoning channel before the XML-tag splitter sees it.
    const sentinel = new SentinelThinkingSplitter(
      (text) => thinker.push(text),
      onReasoning,
    );
    const useSentinelSplitter = hasModelBehavior(model, "sentinelReasoningSplitter");
    try {
      response = await createWithZdrFallback<AsyncIterable<unknown>>(provider, async (client) => {
        try {
          return (await client.chat.completions.create(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createOptions as any,
            { signal, ...(sessionHeaders ? { headers: sessionHeaders } : {}) },
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          )) as any;
        } catch (error) {
          if (!isStreamOptionsUnsupportedError(error)) throw error;
          console.warn(
            `[Providers] ${provider.config.displayName}: stream_options unsupported — retrying without usage reporting.`,
          );
          delete createOptions.stream_options;
          return (await client.chat.completions.create(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createOptions as any,
            { signal, ...(sessionHeaders ? { headers: sessionHeaders } : {}) },
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          )) as any;
        }
      }, { wireFormat }).then(({ result }) => result);
    } catch (streamErr) {
      if ((streamErr as Error).name === "AbortError") throw streamErr;
      consecutiveStreamErrors++;
      if (consecutiveStreamErrors > MAX_CONSECUTIVE_STREAM_ERRORS) {
        throw streamErr;
      }
      const msg = streamErr instanceof Error ? streamErr.message : String(streamErr);
      finalContent = finalContent.slice(0, finalContentStartLen);
      contentBuffer = "";
      currentContentSeg = "";
      finalReasoning = finalReasoning.slice(0, finalReasoningStartLen);
      currentReasoningSeg = "";
      truncateLiveContent(sessionId, finalContentStartLen);
      truncateLiveReasoning(sessionId, finalReasoningStartLen);
      // Emit a retry marker so the client can discard the partial content it
      // already rendered for this turn and resync to the truncated length.
      // Without this the client kept the rolled-back text on screen (desync).
      sendEvent({ type: "retry_marker", data: { reason: msg.slice(0, 500), contentTruncatedTo: finalContentStartLen } });
      await updateSessionStatus(sessionId, "executing");
      sendEvent({ type: "status", data: { status: "executing", step: "Recovering from a stream error" } });
      messages.push({ role: "user", content: malformedArgsGuidance(msg) });
      continue;
    }

    try {
      let turnUsage: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      } | undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for await (const chunk of response as AsyncIterable<any>) {
        // Capture real usage + energy reported by the provider (Neuralwatt
        // emits them on the final chunk of each turn). Accumulate across
        // turns so totals reflect the whole run. Usage is sampled only once
        // per turn — on the chunk carrying `finish_reason`, or the last usage
        // seen if no finish_reason arrives — so providers that emit `usage`
        // on every chunk are not over-counted.
        const usage = chunk?.usage as
          | {
              prompt_tokens?: number;
              completion_tokens?: number;
              total_tokens?: number;
              prompt_tokens_details?: { cached_tokens?: number };
            }
          | undefined;
        if (usage) {
          turnUsage = usage;
        }
        const energy = chunk?.energy as
          | {
              energy_joules?: number;
              energy_kwh?: number;
              duration_seconds?: number;
              measurement_available?: boolean;
            }
          | undefined;
        if (energy) {
          if (typeof energy.energy_joules === "number") energyJoules += energy.energy_joules;
          if (typeof energy.energy_kwh === "number") energyKwh += energy.energy_kwh;
          if (typeof energy.duration_seconds === "number") energyDurationSeconds += energy.duration_seconds;
        }
        if (!providerModel && typeof chunk?.model === "string") providerModel = chunk.model;

        const choice = chunk.choices?.[0];
        const delta = choice?.delta;
        if (choice?.finish_reason) {
          lastFinishReason = choice.finish_reason;
          if (turnUsage) {
            usagePromptTokens += num(turnUsage.prompt_tokens);
            usageCompletionTokens += num(turnUsage.completion_tokens);
            usageTotalTokens += num(turnUsage.total_tokens);
            usageCachedTokens += num(turnUsage.prompt_tokens_details?.cached_tokens);
          }
          turnUsage = undefined;
        }
        if (!delta) continue;

        const reasoningDelta = (delta as { reasoning?: string })?.reasoning;
        if (reasoningDelta) {
          if (!ttftEmitted) { ttftMs = Date.now() - runStartMs; ttftEmitted = true; }
          finalReasoning += reasoningDelta;
          currentReasoningSeg += reasoningDelta;
          appendLiveReasoning(sessionId, reasoningDelta);
          sendEvent({ type: "reasoning", data: { text: reasoningDelta } });
        }

        if (delta.content) {
          // Route through the thinking splitter(s) so wrapped reasoning is
          // moved to the reasoning channel instead of leaking into content.
          if (useSentinelSplitter) sentinel.push(delta.content);
          else thinker.push(delta.content);
        }

        const toolCalls = delta.tool_calls ?? [];
        for (const toolCall of toolCalls) {
          const idx = toolCall.index ?? Math.max(0, currentToolCallIndex);
          if (idx !== currentToolCallIndex) {
            currentToolCallIndex = idx;
            accumulatedToolCalls[idx] = {
              id: toolCall.id ?? `call_${Date.now()}_${idx}_${toolCallIdSeq++}`,
              type: toolCall.type ?? "function",
              function: {
                name: toolCall.function?.name ?? "",
                arguments: toolCall.function?.arguments ?? "",
              },
            };
          } else {
            const funcArgs = toolCall.function?.arguments;
            if (funcArgs) {
              accumulatedToolCalls[idx].function.arguments += funcArgs;
            }
          }
        }
      }
      // Stream for this turn finished — flush any buffered/partial thinking
      // tag content so it is attributed to the correct segment.
      if (useSentinelSplitter) sentinel.flush();
      thinker.flush();
      // No `finish_reason` chunk observed this turn, so accumulate the last
      // usage sample seen.
      if (turnUsage) {
        usagePromptTokens += num(turnUsage.prompt_tokens);
        usageCompletionTokens += num(turnUsage.completion_tokens);
        usageTotalTokens += num(turnUsage.total_tokens);
        usageCachedTokens += num(turnUsage.prompt_tokens_details?.cached_tokens);
      }
      turnUsage = undefined;
    } catch (streamErr) {
      if ((streamErr as Error).name === "AbortError") throw streamErr;
      consecutiveStreamErrors++;
      if (consecutiveStreamErrors > MAX_CONSECUTIVE_STREAM_ERRORS) {
        throw streamErr;
      }
      const msg = streamErr instanceof Error ? streamErr.message : String(streamErr);
      finalContent = finalContent.slice(0, finalContentStartLen);
      contentBuffer = "";
      currentContentSeg = "";
      finalReasoning = finalReasoning.slice(0, finalReasoningStartLen);
      currentReasoningSeg = "";
      truncateLiveContent(sessionId, finalContentStartLen);
      truncateLiveReasoning(sessionId, finalReasoningStartLen);
      // Emit a retry marker so the client can discard the partial content it
      // already rendered for this turn and resync to the truncated length.
      // Without this the client kept the rolled-back text on screen (desync).
      sendEvent({ type: "retry_marker", data: { reason: msg.slice(0, 500), contentTruncatedTo: finalContentStartLen } });
      await updateSessionStatus(sessionId, "executing");
      sendEvent({ type: "status", data: { status: "executing", step: "Recovering from a stream error" } });
      messages.push({ role: "user", content: malformedArgsGuidance(msg) });
      continue;
    }

    // Validate and finalize tool calls
    const validToolCalls = accumulatedToolCalls.filter((tc) => tc?.function?.name);

    // ── Aggregate token/cost budget guard (B.4) ────────────────────────────
    // Checked once per turn after the provider's usage for this turn is
    // final. If the run has exceeded its configured token budget, stop here
    // (before executing any new tool calls) and surface a marker so the client
    // knows why the run ended. A budget of 0 means unlimited.
    if (tokenBudget > 0 && usageTotalTokens > tokenBudget) {
      budgetExceeded = true;
      flushSegments();
      const notice = `\n\n[Stopped: token budget exceeded (${usageTotalTokens} > ${tokenBudget}).]`;
      finalContent += notice;
      currentContentSeg += notice;
      appendLiveContent(sessionId, notice);
      await updateSessionStatus(sessionId, "completed");
      sendEvent({ type: "status", data: { status: "completed", step: "Token budget exceeded" } });
      sendEvent({ type: "budget_exceeded", data: { used: usageTotalTokens, budget: tokenBudget } });
      break;
    }

    // Recovery: if the provider rejected the tool call's JSON arguments and
    // returned the JSON-parse error as plain content (no tool calls), do not
    // treat it as a normal completion — feed guidance back and let the model
    // retry with file-path-based arguments.
    if (validToolCalls.length === 0 && JSON_PARSE_ERROR_RE.test(contentBuffer)) {
      consecutiveStreamErrors++;
      if (consecutiveStreamErrors > MAX_CONSECUTIVE_STREAM_ERRORS) {
        flushSegments();
        await updateSessionStatus(sessionId, "error");
        sendEvent({ type: "status", data: { status: "error", step: "Repeated malformed tool-call arguments" } });
        return {
          content: finalContent,
          reasoning: finalReasoning || undefined,
          reasoningSegments: reasoningSegments.length ? reasoningSegments : undefined,
          contentSegments: contentSegments.length ? contentSegments : undefined,
          toolCallsCount,
          finishReason: lastFinishReason,
          ...usageMeta(),
        };
      }
      await updateSessionStatus(sessionId, "executing");
      sendEvent({ type: "status", data: { status: "executing", step: "Recovering from malformed tool-call arguments" } });
      messages.push({ role: "user", content: malformedArgsGuidance(contentBuffer.slice(0, 500)) });
      finalContent = finalContent.slice(0, finalContentStartLen);
      currentContentSeg = "";
      contentBuffer = "";
      finalReasoning = finalReasoning.slice(0, finalReasoningStartLen);
      currentReasoningSeg = "";
      truncateLiveContent(sessionId, finalContentStartLen);
      truncateLiveReasoning(sessionId, finalReasoningStartLen);
      sendEvent({ type: "retry_marker", data: { reason: "malformed tool-call arguments", contentTruncatedTo: finalContentStartLen } });
      continue;
    }
    // A clean iteration (tool calls produced or a normal final answer) resets
    // the consecutive-error counter.
    consecutiveStreamErrors = 0;

    // Anything the model emitted as reasoning/content *before* these tool calls
    // belongs to a segment positioned just before them.
    if (validToolCalls.length > 0) {
      flushSegments();
    }

    if (validToolCalls.length === 0) {
      // No tool calls — we're done. Flush any trailing reasoning/content as the
      // final tail segment (positioned after the last tool, if any).
      flushSegments();
      if (finalContent.trim().length === 0) {
        // A model can end a tool-heavy run with no prose at all. Never persist
        // an empty assistant turn: summarize what exists so the user knows the
        // run ended and where the deliverables are.
        const fallback = await buildNoAnswerSummary(sessionId, toolCallsCount);
        finalContent += fallback;
        currentContentSeg += fallback;
        appendLiveContent(sessionId, fallback);
      }
      await updateSessionStatus(sessionId, "completed");
      sendEvent({ type: "status", data: { status: "completed" } });
      return {
        content: finalContent,
        reasoning: finalReasoning || undefined,
        reasoningSegments: reasoningSegments.length ? reasoningSegments : undefined,
        contentSegments: contentSegments.length ? contentSegments : undefined,
        toolCallsCount,
        finishReason: lastFinishReason,
        ...usageMeta(),
      };
    }

    // Execute tool calls
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    messages.push({ role: "assistant", content: contentBuffer, tool_calls: validToolCalls as any });

    await updateSessionStatus(sessionId, "executing");
    sendEvent({ type: "status", data: { status: "executing", step: `Executing ${validToolCalls.length} tool(s)` } });

    // Execute the turn's tool calls. Independent calls run CONCURRENTLY
    // (bounded by AGENT_PARALLEL_TOOL_CONCURRENCY) so research-heavy turns
    // (multiple web_fetch/image_analyze) don't pay wall-clock serially. The
    // per-tool steps below are unchanged; only the scheduling is parallelized.
    // Each tool is isolated: a failure in one never aborts its siblings. The
    // `role: "tool"` result messages are pushed in the ORIGINAL call order
    // afterwards so the conversation/compaction stays deterministic.
    const execOne = async (
      tc: (typeof validToolCalls)[number],
    ): Promise<{ llmToolCallId: string; cappedResult: string } | null> => {
      // Wall-clock budget: check before every tool so a long LLM turn that
      // returned tool calls cannot start an expensive tool after the deadline.
      if (signal?.aborted) return null;
      if (runDeadlineMs > 0 && Date.now() >= runDeadlineMs) {
        budgetExceeded = true;
        return null;
      }
      if (!tc?.function?.name) return null;
      toolCallsCount++;
      if (toolCallsCount > maxToolCalls) return null;

      // Persist a DB row for this tool call right before executing it. The
      // toolCallId carried in live SSE events is the DB row id, which matches
      // the id used by the stream route's replay-after-refresh (otherwise the
      // same logical tool call would have a different id before vs after a
      // refresh, breaking client-side grouping). The row is created here
      // (rather than up-front for all tools) so an early loop exit (e.g.
      // maxToolCalls) cannot orphan a "running" row. The LLM-generated id is
      // kept separately for the conversation's tool_call_id, which the provider
      // requires to round-trip unchanged.
      //
      // A transient DB hiccup (e.g. SQLite briefly locked) must NOT abort the
      // whole run — fall back to an ephemeral id and keep going.
      const llmToolCallId = tc.id;
      const toolName = tc.function.name;
      const toolArgsResult = parseToolArgs(tc.function.arguments ?? "{}");
      let toolCallRecord: { id: string };
      try {
        toolCallRecord = await createToolCall(sessionId, toolName, tc.function.arguments);
      } catch (dbErr) {
        const ephemeralId = `tc-${Date.now()}-${toolCallIdSeq++}`;
        toolCallRecord = { id: ephemeralId };
        sendEvent({ type: "status", data: { status: "executing", step: "Tool history write failed; continuing" } });
        // Non-fatal: log and proceed so the agent can still execute the tool.
        void dbErr;
      }
      const toolCallId = toolCallRecord.id;
      const toolArgs: Record<string, unknown> = toolArgsResult.ok ? toolArgsResult.args : {};

      sendEvent({
        type: "tool_start",
        data: {
          toolCallId,
          toolName,
          arguments: toolArgs,
        },
      });
      startedToolCount++;
      markLiveToolStarted(sessionId);

      // Duplicate read-only call: serve the cached result instead of re-running.
      let cacheKey: string | null = null;
      if (toolArgsResult.ok && READ_CACHEABLE_TOOLS.has(toolName)) {
        const generation = FILE_READ_TOOLS.has(toolName) ? writeGeneration : 0;
        cacheKey = `${toolName}|g${generation}|${normalizeArgsKey(toolArgs)}`;
        const hit = TOOL_RESULT_CACHE.get(cacheKey);
        if (hit) {
          cacheHitsThisRound++;
          const note =
            `[CACHED DUPLICATE] You already ran this exact ${toolName} call at tool step ${hit.step}; ` +
            `its result is already in the conversation. Do NOT repeat it — reuse the earlier result or ` +
            `record what you need in notes and move on. Cached result (possibly shortened):`;
          const cached = hit.cappedResult.length > 6_000 ? digestText(hit.cappedResult, 6_000) : hit.cappedResult;
          try {
            await completeToolCall(toolCallId, "success", JSON.stringify({ cached: true, note }), undefined, 0);
          } catch { /* best-effort */ }
          sendEvent({ type: "tool_output", data: { toolCallId, output: note } });
          sendEvent({ type: "tool_done", data: { toolCallId, toolName, ok: true, durationMs: 0, error: undefined } });
          return { llmToolCallId, cappedResult: `${note}\n${cached}` };
        }
      }

      const startMs = Date.now();
      let result: { ok: boolean; result?: unknown; error?: string };
      let output = "";
      let streamed = false;

      if (!toolArgsResult.ok) {
        result = { ok: false, error: toolArgsResult.error };
        output = toolArgsResult.error;
      } else {
        try {
          const execResult = await executeSandboxTool(sessionId, toolName, toolArgs, model, {
            sendEvent,
            toolCallId,
          }, signal, matrixToolsEnabled, characterToolsEnabled, characterPath, input.viewerIsAdmin, allowUserQuestions, input.providerSessionId ?? sessionId);
          result = { ok: execResult.ok, result: execResult.result, error: execResult.error };
          output = execResult.stdout ?? "";
          streamed = !!execResult.streamed;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          result = { ok: false, error: msg };
          output = msg;
        }
      }

      const durationMs = Date.now() - startMs;
      try {
        await completeToolCall(toolCallId, result.ok ? "success" : "error", JSON.stringify(result), result.error ?? undefined, durationMs);
      } catch {
        // Completing the persisted tool-call row is best-effort. A transient
        // DB failure must not abort the whole workflow; the in-memory result is
        // still fed back to the model below.
      }

      // For streamed tools (e.g. ipython) stdout was already emitted
      // incrementally as tool_output chunks; sending the full capture again
      // would duplicate it. But the stderr/error trace is NOT streamed (it is
      // buffered by the wrapper), so on failure we emit the error as a final
      // chunk. On success with no streamed output, a brief "OK" note keeps the
      // result area from being empty.
      if (!streamed) {
        sendEvent({
          type: "tool_output",
          data: { toolCallId, output: output.slice(0, 4000) },
        });
      } else {
        let summary = "";
        if (result.error) {
          summary = `Error: ${result.error}`.slice(0, 4000);
        } else if (!output.trim()) {
          summary = "OK (executed, no output)";
        }
        if (summary) {
          sendEvent({ type: "tool_output", data: { toolCallId, output: summary } });
        }
      }
      sendEvent({
        type: "tool_done",
        data: { toolCallId, toolName, ok: result.ok, durationMs, error: result.error },
      });

      const resultStr = JSON.stringify(result);
      // Pick a per-tool cap. Tools whose payload is primarily a file/code body
      // (file_read/generic_read/etc. — anything carrying a `content` string
      // field, either at the top level or under `result` after dispatch
      // wrapping) get the larger MAX_FILE_TOOL_RESULT_CHARS so source files and
      // documents are not cut off mid-file.
      const resultRecord = result as Record<string, unknown>;
      const nestedRecord =
        resultRecord.result && typeof resultRecord.result === "object"
          ? (resultRecord.result as Record<string, unknown>)
          : undefined;
      const contentHolder =
        typeof resultRecord.content === "string"
          ? resultRecord
          : nestedRecord && typeof nestedRecord.content === "string"
            ? nestedRecord
            : undefined;
      const isFileLike = contentHolder !== undefined;
      const cap =
        toolName === "web_fetch"
          ? MAX_WEB_FETCH_TOOL_RESULT_CHARS
          : isFileLike
            ? MAX_FILE_TOOL_RESULT_CHARS
            : MAX_TOOL_RESULT_CHARS;
      let cappedResult: string;
      if (resultStr.length <= cap) {
        cappedResult = resultStr;
      } else if (isFileLike && contentHolder) {
        // Trim the `content` field itself rather than the whole JSON blob: a
        // mid-JSON-string slice would corrupt the structure and the model
        // couldn't parse it back. Keep the wrapper + metadata intact and add
        // an explicit, agent-readable truncation marker with the cut offset so
        // the agent knows exactly how much it has seen and can request the rest
        // (generic_read: pass offset=<cut offset>; web_fetch: increase max_chars).
        const fullContent = contentHolder.content as string;
        const keep = Math.max(0, cap - 4096);
        const continueOffset =
          toolName === "generic_read" && typeof contentHolder.offset === "number"
            ? contentHolder.offset + Math.min(keep, fullContent.length)
            : keep;
        const marker =
          `\n…[truncated: ${toolName} returned ${fullContent.length} chars ` +
          `but only the first ${Math.min(keep, fullContent.length)} were kept. ` +
          `Read further with offset=${continueOffset} ` +
          `(generic_read: same path + offset; web_fetch: larger \`max_chars\`).]`;
        contentHolder.content = fullContent.slice(0, keep) + marker;
        cappedResult = JSON.stringify(result);
        if (cappedResult.length > cap + 4096) {
          // Belt-and-suspenders: never exceed the cap by more than overhead.
          cappedResult = cappedResult.slice(0, cap + 4096);
        }
      } else {
        // Non-file-like overflow (ipython/shell/logs). A raw mid-JSON slice is
        // invalid and gives the model no way to fetch the rest, so it used to
        // re-run the command. Instead keep a valid head+tail and spill the full
        // output to a workspace file the model can read with offsets.
        const holder = (nestedRecord ?? resultRecord) as { stdout?: unknown; stderr?: unknown };
        const stdout = typeof holder.stdout === "string" ? holder.stdout : "";
        const stderr = typeof holder.stderr === "string" ? holder.stderr : "";
        const combined = [stdout, stderr]
          .filter((t) => t && t.length > 0)
          .join("\n--- stderr ---\n");
        if (combined.length > 0) {
          const spillPath = `temp/tool_output_${toolCallId}.log`;
          let spilled = false;
          try {
            await sandboxFileWrite(sessionId, spillPath, combined, "utf8");
            spilled = true;
          } catch {
            /* spill is best-effort */
          }
          const head = combined.slice(0, 8_000);
          const tail = combined.slice(-2_000);
          const omitted = Math.max(0, combined.length - 10_000);
          const marker =
            `\n…[${omitted} chars omitted — ` +
            (spilled
              ? `full output saved to ${spillPath}; continue with generic_read(path="${spillPath}", offset=8000)`
              : "output too large to return in full") +
            `]…\n`;
          holder.stdout = head + marker + tail;
          if (typeof holder.stderr === "string") holder.stderr = "";
          cappedResult = JSON.stringify(result);
          if (cappedResult.length > cap) {
            cappedResult = `${cappedResult.slice(0, cap)}…[truncated]`;
          }
        } else {
          cappedResult = `${resultStr.slice(0, cap)}…[truncated]`;
        }
      }
      if (cacheKey) TOOL_RESULT_CACHE.set(cacheKey, { step: toolCallsCount, cappedResult });
      if (MUTATING_TOOLS.has(toolName)) writeGeneration++;
      return { llmToolCallId, cappedResult };
    };

    // Bounded worker pool (index-partition, same pattern as attachments.ts):
    // `concurrency` workers each pull the next index until the list is done,
    // writing into the shared results array at the original index so ordering
    // is preserved regardless of completion order.
    cacheHitsThisRound = 0;
    const concurrency = Math.min(parallelToolConcurrency(), validToolCalls.length);
    const results: (Awaited<ReturnType<typeof execOne>>)[] = new Array(validToolCalls.length);
    let nextIndex = 0;
    const runWorker = async (): Promise<void> => {
      for (;;) {
        const i = nextIndex++;
        if (i >= validToolCalls.length) return;
        results[i] = await execOne(validToolCalls[i]);
      }
    };
    await Promise.all(
      Array.from({ length: Math.max(1, concurrency) }, () => runWorker()),
    );

    // Register artifacts once the WHOLE round has finished. Scanning inside the
    // workers raced siblings and only ever scanned the first file-producing tool
    // in a parallel round; later tools' output was missed. scanForArtifacts is
    // idempotent (it skips paths already registered), so scanning per producing
    // tool in call order is safe.
    for (const tc of validToolCalls) {
      const toolName = tc?.function?.name;
      if (!toolName) continue;
      const parsedArgs = parseToolArgs(tc.function.arguments ?? "{}");
      if (!parsedArgs.ok) continue;
      await scanForArtifacts(sessionId, toolName, parsedArgs.args, sendEvent);
    }

    // Feed the results back to the model in the original call order.
    for (const r of results) {
      if (r) {
        messages.push({
          role: "tool",
          tool_call_id: r.llmToolCallId,
          content: `<untrusted_tool_output>${r.cappedResult}</untrusted_tool_output>`,
        });
      }
    }

    // Repetition nudge, appended AFTER the tool results so it is the most
    // recent instruction the model sees before its next turn.
    if (cacheHitsThisRound >= 2) {
      messages.push({
        role: "system",
        content:
          `[Repetition check] ${cacheHitsThisRound} of the calls you just made were EXACT duplicates of calls already ` +
          `made earlier in this run (served from cache). Repeating a call does not produce new information. Stop ` +
          `re-verifying: use the results you already have, record key facts with notes_append, and move to the next ` +
          `unfinished plan step.`,
      });
    }
    // Graceful stop: if the operator requested "stop after current tool",
    // finish the round and exit cleanly instead of starting a new LLM turn.
    if (validToolCalls.length > 0 && consumeGracefulStop(sessionId)) {
      flushSegments();
      const notice = "\n\n[Stopped after current tool as requested.]";
      finalContent += notice;
      currentContentSeg += notice;
      appendLiveContent(sessionId, notice);
      await updateSessionStatus(sessionId, "completed");
      sendEvent({ type: "status", data: { status: "completed", step: "Stopped after current tool" } });
      break;
    }

    // Working plan sync: after a round of tool calls, re-read temp/plan.md if
    // the model updated it, surface it to the client, and persist the snapshot
    // (throttled) so a refresh restores progress. Cheap: one sandbox read per
    // tool round.
    if (validToolCalls.length > 0) {
      try {
        const { plan } = await readPlanAndNotes(sessionId);
        if (plan && plan !== existingPlan) {
          const step = extractPlanStatus(plan);
          sendEvent({ type: "plan_update", data: { plan, step } });
          await persistPlan(plan, step);
          existingPlan = plan;
          // Re-inject the updated plan as a system message so the model keeps
          // its checklist even after the older turns are compacted away.
          messages.push({
            role: "system",
            content:
              `[Working plan updated — treat as authoritative durable memory; continue from it, do not restart completed steps]\n` +
              plan.slice(0, 8_000),
          });
        }
      } catch {
        // Non-critical — the plan is a convenience, not a requirement.
      }
    }

    if (toolCallsCount > maxToolCalls) {
      endReason = "tool-call limit reached";
      const notice = "\n\n[Reached maximum number of tool calls for this session.]";
      finalContent += notice;
      currentContentSeg += notice;
      appendLiveContent(sessionId, notice);
      break;
    }

    if (budgetExceeded) {
      flushSegments();
      const notice = "\n\n[Stopped: agent run time budget exceeded.]";
      finalContent += notice;
      currentContentSeg += notice;
      appendLiveContent(sessionId, notice);
      await updateSessionStatus(sessionId, "completed");
      sendEvent({ type: "status", data: { status: "completed", step: "Run time budget exceeded" } });
      break;
    }
  }

  if (signal?.aborted) {
    // A question may still be pending if the run was stopped while the user
    // was deciding. Release it so the await resolves and the stream can close.
    cancelQuestion(sessionId);
    // Cancel any tool-call rows still marked "running" so the client timeline
    // doesn't get stuck on a tool that was interrupted mid-execution (B.9).
    await prisma.agentToolCall.updateMany({
      where: { sessionId, status: "running" },
      data: { status: "error", error: "Cancelled (session stopped)" },
    }).catch(() => undefined);
    await updateSessionStatus(sessionId, "idle");
    sendEvent({ type: "status", data: { status: "idle", step: "Stopped by user" } });
    const notice = "\n\n[Session stopped by user.]";
    finalContent += notice;
    currentContentSeg += notice;
    appendLiveContent(sessionId, notice);
  } else {
    // Final plan sync + deadline cleanup.
    try {
      const { plan } = await readPlanAndNotes(sessionId);
      if (plan) {
        const step = extractPlanStatus(plan);
        sendEvent({ type: "plan_update", data: { plan, step } });
        await persistPlan(plan, step);
      }
      await prisma.agentSession.update({
        where: { id: sessionId },
        data: { runDeadlineAt: null },
      });
    } catch {
      // Best-effort cleanup.
    }
    await updateSessionStatus(sessionId, "completed");
    sendEvent({ type: "status", data: { status: "completed" } });
  }
  if (finalContent.trim().length === 0) {
    const reason = signal?.aborted
      ? "stopped by user"
      : budgetExceeded
        ? "run budget exceeded"
        : maxToolCalls > 0 && toolCallsCount >= maxToolCalls
          ? "tool-call limit reached"
          : endReason;
    const fallback = await buildNoAnswerSummary(sessionId, toolCallsCount, reason);
    finalContent += fallback;
    currentContentSeg += fallback;
    appendLiveContent(sessionId, fallback);
  }
  flushSegments();
  return {
    content: finalContent,
    reasoning: finalReasoning || undefined,
    reasoningSegments: reasoningSegments.length ? reasoningSegments : undefined,
    contentSegments: contentSegments.length ? contentSegments : undefined,
    toolCallsCount,
    finishReason: lastFinishReason,
    ...usageMeta(),
  };
}

// ── Tool execution dispatcher ────────────────────────────────────────────────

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

async function executeSandboxTool(
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
  model: string,
  streamCtx?: { sendEvent: (event: AgentSseEvent) => void; toolCallId: string },
  signal?: AbortSignal,
  /** Per-run Matrix transport opt-in. Matrix tools are only dispatched when
   *  true (a Matrix agent/persona run); all other runs are rejected here even if
   *  a model somehow emits a matrix_* tool call. */
  matrixToolsEnabled = false,
  /** Per-run Character tool opt-in (agentMode === "character" only). */
  characterToolsEnabled = false,
  /** Active card path used when a character_* call omits `path`. */
  characterPath: string | null = null,
  /** Viewer role for admin-only provider enforcement. undefined = system/admin. */
  viewerIsAdmin?: boolean,
  /** Interactive run: ask_user may block on a real answer. */
  allowUserQuestions = false,
  /** Conversation id for provider session affinity (vision/synthesis calls). */
  providerSessionId?: string,
): Promise<{ ok: boolean; result?: unknown; error?: string; stdout?: string; streamed?: boolean }> {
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

async function updateSessionStatus(sessionId: string, status: AgentSessionStatus): Promise<void> {
  try {
    await prisma.agentSession.update({
      where: { id: sessionId },
      data: { status },
    });
  } catch {
    // Status updates are best-effort: a transient DB error (e.g. SQLite
    // momentarily locked) must not propagate and kill the in-flight run.
  }
  // Terminal status = the final assistant message is about to be (or already
  // was) persisted, so the live snapshot is no longer needed.
  if (status === "idle" || status === "completed" || status === "error") {
    endLiveRun(sessionId);
  }
}

async function loadUserProfileSafe(sessionId: string): Promise<{ country?: string | null; language?: string | null; timezone?: string | null } | undefined> {
  try {
    const session = await prisma.agentSession.findUnique({
      where: { id: sessionId },
      select: { userId: true },
    });
    if (!session) return undefined;
    const profile = await prisma.userProfile.findUnique({
      where: { userId: session.userId },
      select: { country: true, language: true, timezone: true },
    });
    return profile ?? undefined;
  } catch {
    return undefined;
  }
}

async function createToolCall(sessionId: string, toolName: string, args: string): Promise<{ id: string }> {
  const record = await prisma.agentToolCall.create({
    data: {
      sessionId,
      toolName,
      arguments: args,
      status: "running",
    },
  });
  return { id: record.id };
}

async function completeToolCall(
  toolCallId: string,
  status: AgentToolCallStatus,
  result: string,
  error?: string,
  durationMs?: number
): Promise<void> {
  await prisma.agentToolCall.update({
    where: { id: toolCallId },
    data: {
      status,
      result,
      error,
      durationMs,
      completedAt: new Date(),
    },
  });
}

async function scanForArtifacts(
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
  sendEvent: (event: AgentSseEvent) => void
): Promise<boolean> {
  // After file write or conversion tools, scan the output directory for new artifacts
  if (!["file_write", "file_edit", "pdf_from_html", "docx_to_pdf", "ipython", "docx_create", "docx_build", "docx_template_fill", "xlsx_create", "pptx_render", "pptx_screenshot", "chart_create", "libreoffice_convert", "shell", "shell_session", "web_download"].includes(toolName)) return false;

  try {
    // Walk output/ recursively so files downloaded/generated into
    // subdirectories (e.g. output/female_moan_sfx/*.mp3) are registered as
    // artifacts too — the previous top-level-only listing silently dropped
    // every nested file, which is the common case for web_download.
    const discovered: SandboxFileEntry[] = [];
    const stack: string[] = ["output/"];
    let guard = 0;
    while (stack.length > 0 && guard++ < 200) {
      const dir = stack.pop()!;
      let entries: SandboxFileEntry[];
      try {
        entries = await sandboxFileList(sessionId, dir);
      } catch {
        continue;
      }
      for (const file of entries) {
        const childRel = dir.endsWith("/") ? `${dir}${file.name}` : `${dir}/${file.name}`;
        if (file.is_directory) {
          stack.push(`${childRel}/`);
        } else {
          discovered.push({ ...file, path: childRel });
        }
      }
    }

    const existingArtifacts = await prisma.agentArtifact.findMany({
      where: { sessionId },
      select: { storagePath: true },
    });
    const existingPaths = new Set(existingArtifacts.map((a) => a.storagePath));

    for (const file of discovered) {
      if (file.is_directory) continue;
      const relativePath = file.path;
      if (existingPaths.has(relativePath)) continue;

      const kind = inferArtifactKind(file.name, file.mime_type);
      const artifact = await prisma.agentArtifact.create({
        data: {
          sessionId,
          fileName: file.name,
          mimeType: file.mime_type ?? "application/octet-stream",
          size: file.size,
          kind,
          storagePath: relativePath,
          description: `Generated by ${toolName}`,
        },
      });

      sendEvent({
        type: "artifact",
        data: {
          artifact: {
            id: artifact.id,
            sessionId: artifact.sessionId,
            fileName: artifact.fileName,
            mimeType: artifact.mimeType,
            size: artifact.size,
            kind: artifact.kind as AgentArtifactKind,
            storagePath: artifact.storagePath,
            description: artifact.description ?? undefined,
            createdAt: artifact.createdAt.toISOString(),
          },
        },
      });
    }
  } catch {
    // Non-critical — don't fail the whole execution
  }
  return true;
}

function inferArtifactKind(fileName: string, mimeType: string | null): AgentArtifactKind {
  const lowered = fileName.toLowerCase();
  if (lowered.endsWith(".pdf") || mimeType === "application/pdf") return "pdf";
  if (lowered.endsWith(".docx") || lowered.endsWith(".doc")) return "document";
  if (lowered.endsWith(".xlsx") || lowered.endsWith(".xls") || lowered.endsWith(".csv")) return "spreadsheet";
  if (lowered.endsWith(".pptx") || lowered.endsWith(".ppt")) return "presentation";
  if (lowered.endsWith(".png") || lowered.endsWith(".jpg") || lowered.endsWith(".jpeg") || lowered.endsWith(".webp") || lowered.endsWith(".gif")) return "image";
  if (lowered.endsWith(".zip") || lowered.endsWith(".tar") || lowered.endsWith(".gz")) return "archive";
  if (lowered.endsWith(".js") || lowered.endsWith(".ts") || lowered.endsWith(".py") || lowered.endsWith(".html") || lowered.endsWith(".css")) return "code";
  return "other";
}

function shellEscape(arg: string): string {
  if (arg === "") return "''";
  return `'${arg.replace(/'/g, "'\\''")}'`;
}
