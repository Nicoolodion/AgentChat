/**
 * Unified transcript schema shared by:
 *   - the Rust local engine (local SQLite storage),
 *   - server handoff import/export,
 *   - web/native cloud-mode message reconstruction.
 *
 * Every field is plain JSON so it round-trips through SQLite, HTTP and SSE.
 */

import type { RuntimeMode } from "./constants";

export type TranscriptRole = "system" | "user" | "assistant" | "tool";

export type TranscriptSegment = {
  text: string;
  beforeToolIndex: number;
};

export type TranscriptToolStatus = "running" | "success" | "error";

export type TranscriptToolCall = {
  toolCallId: string;
  toolName: string;
  status: TranscriptToolStatus;
  arguments?: Record<string, unknown>;
  output?: string;
  error?: string;
  durationMs?: number;
  createdAt?: string;
  completedAt?: string;
  /** Where the tool ran; Mixed chats interleave local and cloud tools. */
  execution?: "local" | "cloud";
};

export type TranscriptAttachmentRef = {
  id: string;
  fileName: string;
  mimeType: string;
  size: number;
  kind: string;
};

export type TranscriptFileRef = {
  /** Workspace-relative path (POSIX separators). */
  path: string;
  kind?: "upload" | "output" | "temp" | "file";
  size?: number;
  mimeType?: string;
  sha256?: string;
  /** Set when the file could not be located during export. */
  missing?: boolean;
};

export type TranscriptUsage = {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  energyJoules?: number;
  energyKwh?: number;
  energyDurationSeconds?: number;
  providerModel?: string;
  ttftMs?: number;
  avgTokensPerSecond?: number;
};

export type TranscriptMessage = {
  id: string;
  role: TranscriptRole;
  content: string;
  reasoning?: string;
  reasoningSegments?: TranscriptSegment[];
  contentSegments?: TranscriptSegment[];
  toolPayload?: string;
  toolCalls?: TranscriptToolCall[];
  attachments?: TranscriptAttachmentRef[];
  files?: TranscriptFileRef[];
  usage?: TranscriptUsage;
  providerModel?: string;
  ttftMs?: number;
  avgTokensPerSecond?: number;
  /** Internal synthetic note (e.g. cloud-task completion wake) not shown as a user turn. */
  hidden?: boolean;
  /** Originating execution mode when known. */
  createdAt: string;
};

export type Transcript = {
  version: 1;
  chatId?: string;
  title?: string;
  model?: string;
  mode?: RuntimeMode;
  /** Files in upload/output referenced by messages or explicitly attached. */
  files?: TranscriptFileRef[];
  messages: TranscriptMessage[];
  exportedAt: string;
  metadata?: Record<string, string | number | boolean | null>;
};

/** Result envelope returned by a local tool executor. */
export type LocalToolResult = {
  ok: boolean;
  output: string;
  error?: string;
  recoveryHint?: string;
  images?: Array<{
    mimeType: string;
    dataBase64?: string;
    path?: string;
  }>;
  files?: TranscriptFileRef[];
  meta?: Record<string, unknown>;
};

export function isTranscriptSegment(value: unknown): value is TranscriptSegment {
  if (!value || typeof value !== "object") return false;
  const seg = value as { text?: unknown; beforeToolIndex?: unknown };
  return typeof seg.text === "string" && typeof seg.beforeToolIndex === "number";
}

export function normalizeTranscriptSegments(value: unknown): TranscriptSegment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter(isTranscriptSegment).map((s) => ({
    text: s.text,
    beforeToolIndex: s.beforeToolIndex,
  }));
  return out.length ? out : undefined;
}
