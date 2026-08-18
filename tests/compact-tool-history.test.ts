import { describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions/completions";

import { compactToolHistory } from "@/lib/agent/orchestrator";

// Helpers to build realistic conversation fragments.
const user = (content: string): ChatCompletionMessageParam => ({ role: "user", content });
const assistant = (content: string): ChatCompletionMessageParam => ({ role: "assistant", content });

function toolRound(
  id: string,
  toolName = "web_fetch",
  args = '{"url":"https://example.com"}',
  result = "OK",
): ChatCompletionMessageParam[] {
  return [
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id, type: "function", function: { name: toolName, arguments: args } }],
    } as ChatCompletionMessageParam,
    { role: "tool", tool_call_id: id, content: result } as ChatCompletionMessageParam,
  ];
}

// A realistic-size tool result (~500 chars) so a handful of rounds push the
// working conversation past the 80% compaction threshold of the small context
// lengths used below (estimateTokens ≈ chars/4).
function bigToolRound(id: string, tag = "res"): ChatCompletionMessageParam[] {
  return toolRound(id, "web_fetch", "{}", `${tag}-${id}-` + "d".repeat(500));
}

// ~2500 tokens worth of chars — big enough to cross the 80% threshold of the
// small context lengths used below (estimateTokens ≈ chars/4).
const bigUser = user("x".repeat(10_000));

// 8 tool rounds so that with COMPACT_KEEP_ROUNDS=6 the oldest 2 rounds land in
// the compressible prefix.
function eightRounds(): ChatCompletionMessageParam[] {
  const rounds: ChatCompletionMessageParam[] = [];
  for (let i = 0; i < 8; i++) rounds.push(...bigToolRound(`c${i}`));
  return rounds;
}

describe("compactToolHistory", () => {
  it("returns the input unchanged when context length is unknown or non-positive", () => {
    const msgs = [bigUser, ...toolRound("c1")];
    expect(compactToolHistory(msgs)).toBe(msgs);
    expect(compactToolHistory(msgs, 0)).toBe(msgs);
    expect(compactToolHistory(msgs, -5)).toBe(msgs);
  });

  it("returns the input unchanged when under the 80% token budget", () => {
    const msgs = [user("hi"), assistant("hello")];
    expect(compactToolHistory(msgs, 100_000)).toBe(msgs);
  });

  it("does not compact a prefix without tool rounds (single huge user message)", () => {
    const msgs = [bigUser];
    expect(compactToolHistory(msgs, 1_000)).toBe(msgs);
  });

  it("compacts old tool rounds and keeps the most recent rounds verbatim", () => {
    const msgs = [user("initial ask"), ...eightRounds(), bigUser];
    // Total ≈ 2500 (bigUser) + 8 rounds × ~130 tokens ≈ 3540 > 0.8 × 4000 = 3200.
    const out = compactToolHistory(msgs, 4_000);
    expect(out).not.toBe(msgs);

    // First message is the digest; it mentions the old round's result.
    const digest = out[0];
    expect(digest.role).toBe("user");
    expect(String(digest.content)).toContain("[Earlier tool activity compacted");
    expect(String(digest.content)).toContain("res-c0-");
    expect(String(digest.content)).toContain("assistant tools: web_fetch");

    // The most recent rounds stay verbatim (digest only covered c0..c1).
    const joined = out.map((m) => JSON.stringify(m)).join("\n");
    expect(joined).toContain("res-c7-");
    // The recent rounds' tool_call ids appear as real tool_call entries.
    expect(joined).toContain('"id":"c7"');
    // The old rounds' ids appear only inside the digested text (never as a
    // tool_call/tool_call_id entry).
    expect(joined).not.toContain('"id":"c0"');
    expect(joined).not.toContain('"tool_call_id":"c0"');

    // The last user turn is preserved verbatim after the digest.
    const lastUser = out.find((m) => m.role === "user" && m.content === "x".repeat(10_000));
    expect(lastUser).toBeDefined();
  });

  it("preserves the last user instruction verbatim after the digest", () => {
    const msgs = [
      user("first instruction"),
      ...eightRounds(),
      user("the active instruction"),
    ];
    const out = compactToolHistory(msgs, 4_000);
    const texts = out
      .filter((m) => m.role === "user")
      .map((m) => (typeof m.content === "string" ? m.content : ""));
    expect(texts).toContain("the active instruction");
    expect(texts).toContain("first instruction"); // replayed verbatim too
  });

  it("digests tool results truncated to 160 chars", () => {
    const rounds = [
      ...toolRound("c0", "web_fetch", "{}", "r".repeat(500)),
      ...bigToolRound("c1"),
      ...bigToolRound("c2"),
      ...bigToolRound("c3"),
      ...bigToolRound("c4"),
      ...bigToolRound("c5"),
      ...bigToolRound("c6"),
      ...bigToolRound("c7"),
    ];
    const msgs = [user("prefix"), ...rounds];
    // 8 rounds ≈ 1060 tokens > 0.8 × 1000 = 800.
    const out = compactToolHistory(msgs, 1_000);
    const digest = String(out[0].content);
    expect(digest).toContain("result: " + "r".repeat(160));
    expect(digest).not.toContain("result: " + "r".repeat(161));
  });

  it("does not mutate the input array", () => {
    const msgs = [user("prefix"), ...eightRounds(), bigUser];
    const snapshot = JSON.parse(JSON.stringify(msgs));
    compactToolHistory(msgs, 4_000);
    expect(msgs).toEqual(snapshot);
  });

  it("keeps up to COMPACT_KEEP_ROUNDS recent rounds verbatim", () => {
    const rounds: ChatCompletionMessageParam[] = [];
    for (let i = 0; i < 10; i++) rounds.push(...bigToolRound(`c${i}`));
    const msgs = [user("prefix"), ...rounds, bigUser];
    // 10 rounds ≈ 1330 tokens + bigUser 2500 ≈ 3830 > 0.8 × 4000 = 3200.
    const out = compactToolHistory(msgs, 4_000);
    const joined = out.map((m) => JSON.stringify(m)).join("\n");
    // Last 6 rounds (c4..c9) kept verbatim as real tool_call entries.
    for (let i = 4; i < 10; i++) {
      expect(joined).toContain(`"id":"c${i}"`);
    }
    // Oldest 4 rounds (c0..c3) digested — their ids must not appear as
    // tool_call / tool_call_id entries (they may appear in digested text).
    for (let i = 0; i < 4; i++) {
      expect(joined).not.toContain(`"id":"c${i}"`);
      expect(joined).not.toContain(`"tool_call_id":"c${i}"`);
    }
  });
});
