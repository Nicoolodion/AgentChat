import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  answerQuestion,
  beginQuestion,
  cancelQuestion,
  getPendingQuestion,
  hasPendingQuestion,
  resetAskUserStateForTests,
} from "@/lib/agent/ask-user";
import { buildSystemPrompt, getAgentToolSchemas } from "@/lib/agent/tool-schemas";

const base = {
  sessionId: "s1",
  toolCallId: "tc1",
  question: "Which page budget should I target?",
  options: [
    { label: "8 pages (max allowed)" },
    { label: "4 pages (2 per student)" },
    { label: "6 pages" },
  ],
};

describe("ask_user registry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    process.env.AGENT_ASK_USER_TIMEOUT_SECONDS = "600";
    resetAskUserStateForTests();
  });

  afterEach(() => {
    resetAskUserStateForTests();
    vi.useRealTimers();
    delete process.env.AGENT_ASK_USER_TIMEOUT_SECONDS;
  });

  it("registers a question and resolves it with the selected label", async () => {
    const started = beginQuestion(base);
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    expect(getPendingQuestion("s1")?.questionId).toBe(started.question.questionId);
    expect(started.question.options).toHaveLength(3);
    expect(started.question.allowCustom).toBe(true);

    const result = answerQuestion("s1", started.question.questionId, ["8 pages (max allowed)"]);
    expect(result.ok).toBe(true);
    await expect(started.answer).resolves.toEqual(["8 pages (max allowed)"]);
    expect(hasPendingQuestion("s1")).toBe(false);
  });

  it("accepts a custom answer", async () => {
    const started = beginQuestion(base);
    if (!started.ok) throw new Error(started.error);
    const result = answerQuestion("s1", started.question.questionId, ["A5, single page"]);
    expect(result.ok).toBe(true);
    await expect(started.answer).resolves.toEqual(["A5, single page"]);
  });

  it("rejects a second question while one is pending", () => {
    const first = beginQuestion(base);
    expect(first.ok).toBe(true);
    const second = beginQuestion({ ...base, question: "Second?" });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error).toMatch(/already waiting/i);
  });

  it("requires at least two distinct options", () => {
    const started = beginQuestion({
      ...base,
      options: [{ label: "only one" }, { label: "ONLY ONE" }],
    });
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error).toMatch(/at least 2/i);
  });

  it("rejects multiple answers for a single-choice question", async () => {
    const started = beginQuestion(base);
    if (!started.ok) throw new Error(started.error);
    const result = answerQuestion("s1", started.question.questionId, ["A", "B"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("invalid");
    expect(hasPendingQuestion("s1")).toBe(true);
    cancelQuestion("s1");
    await started.answer;
  });

  it("times out with null instead of leaving the run blocked", async () => {
    process.env.AGENT_ASK_USER_TIMEOUT_SECONDS = "30";
    const started = beginQuestion(base);
    if (!started.ok) throw new Error(started.error);

    await vi.advanceTimersByTimeAsync(30_000);
    await expect(started.answer).resolves.toBeNull();
    expect(hasPendingQuestion("s1")).toBe(false);
  });

  it("resolves with null when the run is aborted", async () => {
    const ac = new AbortController();
    const started = beginQuestion(base, ac.signal);
    if (!started.ok) throw new Error(started.error);

    ac.abort();
    await expect(started.answer).resolves.toBeNull();
    expect(hasPendingQuestion("s1")).toBe(false);
  });

  it("reports not_found for an unknown or expired question", () => {
    const result = answerQuestion("s1", "q_missing", ["A"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("not_found");
  });

  it("does not accept a question id from another session", async () => {
    const started = beginQuestion(base);
    if (!started.ok) throw new Error(started.error);
    beginQuestion({
      ...base,
      sessionId: "s2",
      question: "Other session?",
      options: [{ label: "yes" }, { label: "no" }],
    });

    const result = answerQuestion("s2", started.question.questionId, ["yes"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("mismatch");

    cancelQuestion("s1");
    cancelQuestion("s2");
    await started.answer;
  });
});

describe("ask_user gating", () => {
  const names = (enabled: boolean) =>
    getAgentToolSchemas(true, true, false, false, enabled).map((t) =>
      t.type === "function" ? t.function.name : "",
    );

  it("advertises ask_user only to interactive runs", () => {
    expect(names(true)).toContain("ask_user");
    expect(names(false)).not.toContain("ask_user");
  });

  it("documents ask_user in the prompt only for interactive runs", () => {
    expect(buildSystemPrompt(undefined, { userQuestionsEnabled: true })).toContain("ask_user");
    expect(buildSystemPrompt(undefined, { userQuestionsEnabled: false })).not.toContain("ask_user");
  });
});
