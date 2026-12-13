/**
 * ask_user — let an agent run pause on a question without ending the run.
 *
 * The orchestrator emits a `question` SSE event carrying the prompt and the
 * options, then awaits a promise. The client renders the question card and
 * POSTs the chosen label(s) to `/api/agent/sessions/:id/answer`; that route
 * resolves the promise, the tool call completes, and the ReAct loop continues
 * in the same run — no extra user message, no restart.
 *
 * State is process-local on purpose: it only needs to survive the lifetime of
 * the HTTP stream. A server restart marks running sessions as interrupted
 * (runner-store.resetStuckSessions), so there is nothing meaningful to resume.
 */

import { randomUUID } from "node:crypto";

export type AgentQuestionOption = {
  label: string;
  description?: string;
};

export type AgentQuestion = {
  questionId: string;
  sessionId: string;
  toolCallId: string;
  question: string;
  /** Short label shown above the question, e.g. "Page budget". */
  header?: string;
  options: AgentQuestionOption[];
  /** Whether the UI offers a free-text answer in addition to the options. */
  allowCustom: boolean;
  /** Whether more than one option may be selected. */
  multiple: boolean;
  createdAt: number;
};

export type AskUserInput = {
  sessionId: string;
  toolCallId: string;
  question: string;
  header?: string;
  options: AgentQuestionOption[];
  allowCustom?: boolean;
  multiple?: boolean;
};

export type BeginQuestionResult =
  | { ok: true; question: AgentQuestion; answer: Promise<string[] | null> }
  | { ok: false; error: string };

export type AnswerQuestionResult =
  | { ok: true; question: AgentQuestion; answers: string[] }
  | { ok: false; code: "not_found" | "mismatch" | "invalid"; error: string };

type PendingQuestion = {
  question: AgentQuestion;
  resolve: (answers: string[] | null) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
};

const pendingById = new Map<string, PendingQuestion>();
const pendingBySession = new Map<string, PendingQuestion>();

export const ASK_USER_MAX_OPTIONS = 6;
export const ASK_USER_MIN_OPTIONS = 2;

function askUserTimeoutMs(): number {
  const raw = Number(process.env.AGENT_ASK_USER_TIMEOUT_SECONDS);
  const seconds = Number.isFinite(raw) && raw > 0 ? raw : 600;
  return Math.max(30, Math.min(seconds, 86_400)) * 1000;
}

function cleanup(pending: PendingQuestion): void {
  clearTimeout(pending.timer);
  if (pending.signal && pending.onAbort) {
    pending.signal.removeEventListener("abort", pending.onAbort);
  }
  pendingById.delete(pending.question.questionId);
  const sessionPending = pendingBySession.get(pending.question.sessionId);
  if (sessionPending?.question.questionId === pending.question.questionId) {
    pendingBySession.delete(pending.question.sessionId);
  }
}

function settle(pending: PendingQuestion, answers: string[] | null): void {
  cleanup(pending);
  pending.resolve(answers);
}

function normalizeOptions(raw: unknown): AgentQuestionOption[] | { error: string } {
  if (!Array.isArray(raw)) return { error: "options must be an array of { label, description? }." };
  const options: AgentQuestionOption[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry === "string") {
      const label = entry.trim();
      if (label) options.push({ label: label.slice(0, 200) });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const label = String(record.label ?? "").trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const description = String(record.description ?? "").trim();
    options.push({
      label: label.slice(0, 200),
      ...(description ? { description: description.slice(0, 400) } : {}),
    });
  }
  if (options.length < ASK_USER_MIN_OPTIONS) {
    return {
      error: `options must contain at least ${ASK_USER_MIN_OPTIONS} distinct choices (received ${options.length}).`,
    };
  }
  return options.slice(0, ASK_USER_MAX_OPTIONS);
}

/**
 * Register a question and return the promise that settles when the user
 * answers, the question times out, or the run is aborted.
 *
 * Only one question may be pending per session at a time. Rejecting a second
 * one (rather than queueing it) keeps the UI unambiguous when a model asks
 * several questions in one tool round.
 */
export function beginQuestion(input: AskUserInput, signal?: AbortSignal): BeginQuestionResult {
  const questionText = String(input.question ?? "").trim();
  if (!questionText) return { ok: false, error: "question must not be empty." };

  const existing = pendingBySession.get(input.sessionId);
  if (existing) {
    return {
      ok: false,
      error: `A question is already waiting for an answer in this session ("${existing.question.question.slice(0, 120)}"). Wait for it to be answered instead of asking again.`,
    };
  }

  const options = normalizeOptions(input.options);
  if (!Array.isArray(options)) return { ok: false, error: options.error };

  if (signal?.aborted) {
    return { ok: false, error: "The run was cancelled before the question could be shown." };
  }

  const question: AgentQuestion = {
    questionId: `q_${randomUUID()}`,
    sessionId: input.sessionId,
    toolCallId: input.toolCallId,
    question: questionText.slice(0, 4_000),
    ...(input.header && input.header.trim()
      ? { header: input.header.trim().slice(0, 80) }
      : {}),
    options,
    allowCustom: input.allowCustom !== false,
    multiple: input.multiple === true,
    createdAt: Date.now(),
  };

  let resolve!: (answers: string[] | null) => void;
  const answer = new Promise<string[] | null>((res) => {
    resolve = res;
  });

  const timer = setTimeout(() => {
    const pending = pendingById.get(question.questionId);
    if (pending) settle(pending, null);
  }, askUserTimeoutMs());
  // Never keep a Node process alive just because a question is pending.
  timer.unref?.();

  const pending: PendingQuestion = { question, resolve, timer, signal };

  if (signal) {
    const onAbort = () => {
      const current = pendingById.get(question.questionId);
      if (current) settle(current, null);
    };
    pending.onAbort = onAbort;
    signal.addEventListener("abort", onAbort, { once: true });
  }

  pendingById.set(question.questionId, pending);
  pendingBySession.set(question.sessionId, pending);

  return { ok: true, question, answer };
}

/**
 * Resolve a pending question with the user's answer(s).
 *
 * `answers` carries the selected option labels (and/or a custom text answer,
 * which the UI sends as its own entry). Values are trimmed and bounded before
 * they reach the model.
 */
export function answerQuestion(
  sessionId: string,
  questionId: string,
  answers: string[],
): AnswerQuestionResult {
  const pending = pendingBySession.get(sessionId);
  if (!pending) {
    return {
      ok: false,
      code: "not_found",
      error: "No question is waiting for an answer in this session (it may have timed out or the run already ended).",
    };
  }
  if (pending.question.questionId !== questionId) {
    return {
      ok: false,
      code: "mismatch",
      error: "That question id does not match the question currently waiting in this session.",
    };
  }

  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(answers) ? answers : []) {
    if (typeof raw !== "string") continue;
    const value = raw.trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(value.slice(0, 2_000));
    if (normalized.length >= 20) break;
  }
  if (normalized.length === 0) {
    return { ok: false, code: "invalid", error: "At least one answer is required." };
  }
  if (!pending.question.multiple && normalized.length > 1) {
    return {
      ok: false,
      code: "invalid",
      error: "This question expects a single answer.",
    };
  }

  settle(pending, normalized);
  return { ok: true, question: pending.question, answers: normalized };
}

/** Cancel any pending question (stop/abort/cleanup). Resolves the tool with null. */
export function cancelQuestion(sessionId: string): boolean {
  const pending = pendingBySession.get(sessionId);
  if (!pending) return false;
  settle(pending, null);
  return true;
}

/** The currently pending question for a session, if any (safe to send to clients). */
export function getPendingQuestion(sessionId: string): AgentQuestion | null {
  return pendingBySession.get(sessionId)?.question ?? null;
}

export function hasPendingQuestion(sessionId: string): boolean {
  return pendingBySession.has(sessionId);
}

/** Test hook: drop all registry state without resolving. */
export function resetAskUserStateForTests(): void {
  for (const pending of pendingById.values()) {
    clearTimeout(pending.timer);
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
  }
  pendingById.clear();
  pendingBySession.clear();
}
