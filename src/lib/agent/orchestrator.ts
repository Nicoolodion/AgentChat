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
import { reloadAppSettings } from "@/lib/app-settings";
import {
  createWithZdrFallback,
  hasModelBehavior,
  isModelAllowedForViewer,
  isStreamOptionsUnsupportedError,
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
  AgentSseEvent,
  AgentSessionStatus,
  AgentToolCallStatus,
} from "./types";
import { parseToolArgs } from "./parse-args";
import { SentinelThinkingSplitter, ThinkingSplitter } from "@/lib/providers/thinking-splitter";
import { executeSandboxTool } from "./tool-executor";
export { formatPdfAudit, parseImageSections, summarizePdfAudit } from "./tool-executor";
import { scanForArtifacts } from "./tool-artifacts";
import { cancelQuestion } from "./ask-user";
import { getOcrStatus, getWhisperStatus } from "./sandbox";
import { parallelToolConcurrency, supportsParallelToolCalls } from "./model-capabilities";
import { SKILL_EXTENSIONS, buildSystemPrompt, getAgentToolSchemas } from "./tool-schemas";
import { WEB_FETCH_MAX_OUTPUT_CHARS } from "./web-tools";
import {
  sandboxFileList,
  sandboxFileRead,
  sandboxFileWrite,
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
  taskSource?: "mobile" | "email" | "desktop" | "native";
  /** Per-run wall-clock budget override (seconds; 0 = unlimited). Falls back to
   *  AGENT_MAX_RUN_SECONDS. Native cloud tasks pass the admin maxRunSeconds. */
  maxRunSeconds?: number;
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
  /**
   * Optional image data URLs attached to the current user turn (multimodal
   * content). Callers stage the attachment in upload/ so the agent can also
   * inspect it with image_analyze, but passing it directly lets vision models
   * answer about the image without an extra tool round-trip.
   */
  userImages?: string[];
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
  /** True when the provider retried without the ZDR header. */
  zdrFallback?: boolean;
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

  const userImageParts = (input.userImages ?? [])
    .filter((url): url is string => typeof url === "string" && url.length > 0)
    .map((url) => ({
      type: "image_url" as const,
      image_url: { url, detail: "auto" as const },
    }));
  if (userImageParts.length > 0) {
    messages.push({
      role: "user",
      content: [{ type: "text", text: userMessage }, ...userImageParts],
    } as ChatCompletionMessageParam);
  } else {
    messages.push({ role: "user", content: userMessage });
  }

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
  let zdrFallback = false;
  const runStartMs = Date.now();
  let ttftMs: number | undefined;
  let ttftEmitted = false;

  // Wall-clock run budget (seconds, 0 = unlimited). A deadline is persisted on
  // the session row so the poller can detect a runaway even if the
  // orchestrator died mid-run; the loop also enforces it at each tool
  // boundary.
  const effectiveMaxRunSeconds = input.maxRunSeconds ?? env.AGENT_MAX_RUN_SECONDS;
  const maxRunMs = effectiveMaxRunSeconds > 0 ? effectiveMaxRunSeconds * 1000 : 0;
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
      ...(zdrFallback ? { zdrFallback: true } : {}),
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
      }, { wireFormat }).then(({ result, zdrFallback: fallback }) => {
        if (fallback) zdrFallback = true;
        return result;
      });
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
    //
    // Tool rows + `tool_start` events are reserved/emitted in CALL ORDER
    // BEFORE the concurrent workers execute, so ordered content segments
    // (beforeToolIndex) and the persisted tool-call list line up even when
    // calls finish out of order.
    type PreparedTool = {
      llmToolCallId: string;
      toolCallId: string;
      toolName: string;
      toolArgs: Record<string, unknown>;
      toolArgsResult: ReturnType<typeof parseToolArgs>;
    };
    const preparedTools: PreparedTool[] = [];
    for (const tc of validToolCalls) {
      // Wall-clock budget: check before every tool so a long LLM turn that
      // returned tool calls cannot start an expensive tool after the deadline.
      if (signal?.aborted) break;
      if (runDeadlineMs > 0 && Date.now() >= runDeadlineMs) {
        budgetExceeded = true;
        break;
      }
      if (!tc?.function?.name) continue;
      toolCallsCount++;
      if (toolCallsCount > maxToolCalls) continue;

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

      preparedTools.push({ llmToolCallId, toolCallId, toolName, toolArgs, toolArgsResult });
    }

    const execOne = async (
      prepared: PreparedTool | undefined,
    ): Promise<{ llmToolCallId: string; cappedResult: string } | null> => {
      if (!prepared) return null;
      if (signal?.aborted) return null;
      if (runDeadlineMs > 0 && Date.now() >= runDeadlineMs) {
        budgetExceeded = true;
        return null;
      }
      const { llmToolCallId, toolCallId, toolName, toolArgs, toolArgsResult } = prepared;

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
          const execResult = await executeSandboxTool(
            {
              sessionId,
              model,
              sendEvent,
              signal,
              streamCtx: { sendEvent, toolCallId },
              matrixToolsEnabled,
              characterToolsEnabled,
              characterPath,
              viewerIsAdmin: input.viewerIsAdmin,
              allowUserQuestions,
              providerSessionId: input.providerSessionId ?? sessionId,
            },
            toolName,
            toolArgs,
          );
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
    const concurrency = Math.min(parallelToolConcurrency(), Math.max(1, preparedTools.length));
    const results: (Awaited<ReturnType<typeof execOne>>)[] = new Array(preparedTools.length);
    let nextIndex = 0;
    const runWorker = async (): Promise<void> => {
      for (;;) {
        const i = nextIndex++;
        if (i >= preparedTools.length) return;
        results[i] = await execOne(preparedTools[i]);
      }
    };
    if (preparedTools.length > 0) {
      await Promise.all(
        Array.from({ length: Math.max(1, concurrency) }, () => runWorker()),
      );
    }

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
