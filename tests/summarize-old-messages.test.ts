import { describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions/completions";

import { summarizeOldMessages } from "@/lib/agent/orchestrator";

const user = (content: string): ChatCompletionMessageParam => ({ role: "user", content });
const assistant = (content: string): ChatCompletionMessageParam => ({ role: "assistant", content });
const system = (content: string): ChatCompletionMessageParam => ({ role: "system", content });

function toolRound(id: string, result = "OK"): ChatCompletionMessageParam[] {
  return [
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id, type: "function", function: { name: "web_fetch", arguments: "{}" } }],
    } as ChatCompletionMessageParam,
    { role: "tool", tool_call_id: id, content: result } as ChatCompletionMessageParam,
  ];
}

// ~25k tokens worth of characters to blow past the token budget.
const bigUser = user("y".repeat(100_000));

describe("summarizeOldMessages", () => {
  it("returns the input unchanged when under the token budget", () => {
    const msgs = [system("sys"), user("hi"), assistant("hello")];
    expect(summarizeOldMessages(msgs, 200_000)).toBe(msgs);
  });

  it("returns the input unchanged when under the char budget (unknown context)", () => {
    const msgs = [user("hi"), assistant("hello")];
    expect(summarizeOldMessages(msgs)).toBe(msgs);
  });

  it("summarizes the old tail and keeps the system message at the front", () => {
    const msgs = [
      system("sys"),
      bigUser,
      user("old 1"),
      assistant("old a1"),
      user("old 2"),
      assistant("old a2"),
      user("old 3"),
      assistant("old a3"),
      user("recent ask"),
      assistant("recent answer"),
    ];
    const out = summarizeOldMessages(msgs, 8_000);
    expect(out[0]).toEqual({ role: "system", content: "sys" });
    // [system, summary user, ack assistant, recent tail...]
    const summary = out[1];
    expect(summary.role).toBe("user");
    expect(String(summary.content)).toContain("[Earlier conversation summarized]");
    expect(String(summary.content)).toContain("user: " + "y".repeat(200));
    expect(out[2]).toEqual({ role: "assistant", content: "Understood. I will continue from where we left off." });
    // The recent tail is preserved verbatim after the ack.
    expect(out.some((m) => m.role === "user" && m.content === "recent ask")).toBe(true);
  });

  it("returns the input unchanged when there is nothing old to summarize", () => {
    const msgs = [user("only"), assistant("two")];
    expect(summarizeOldMessages(msgs, 1_000)).toBe(msgs);
  });

  it("keeps tool-call/tool-reply groups atomic across the cut", () => {
    const msgs = [
      system("sys"),
      user("old ask 1"),
      ...toolRound("c1"),
      user("old ask 2"),
      ...toolRound("c2"),
      user("recent ask"),
      ...toolRound("c3"),
    ];
    const out = summarizeOldMessages(msgs, 30_000);
    const joined = out.map((m) => JSON.stringify(m)).join("\n");
    // Recent round c3 is kept whole.
    expect(joined).toContain("c3");
    // The old round c2 is either entirely old (summarized) or entirely recent;
    // never split. Since it sits right before the recent tail boundary, verify
    // that no tool reply appears without its assistant tool_calls message.
    for (const m of out) {
      if (m.role === "tool") {
        expect(out[out.indexOf(m) - 1]?.role).toBe("assistant");
      }
    }
  });

  it("keeps a smaller tail for small contexts (< 16000)", () => {
    const msgs = [
      system("sys"),
      bigUser,
      user("r1"),
      assistant("a1"),
      user("r2"),
      assistant("a2"),
      user("r3"),
      assistant("a3"),
      user("r4"),
      assistant("a4"),
      user("r5"),
      assistant("a5"),
    ];
    const out = summarizeOldMessages(msgs, 8_000);
    // 6 recent messages kept: r3..a5 (units walk from the end, >= 6 messages).
    const kept = out.filter((m) => m.role !== "system" && !(m.role === "user" && String(m.content).startsWith("[Earlier")) && !(m.role === "assistant" && m.content === "Understood. I will continue from where we left off."));
    expect(kept.length).toBeGreaterThanOrEqual(6);
    // The summary user message is present.
    expect(out.some((m) => m.role === "user" && String(m.content).startsWith("[Earlier"))).toBe(true);
  });

  it("summarizes via the legacy char guard when context length is unknown", () => {
    const long = "z".repeat(90_000);
    // Enough messages that the tail walk (recentCount=10) leaves some old.
    const msgs = [
      user(long),
      user("old 1"),
      assistant("old a1"),
      user("old 2"),
      assistant("old a2"),
      user("old 3"),
      assistant("old a3"),
      user("old 4"),
      assistant("old a4"),
      user("old 5"),
      assistant("old a5"),
      user("recent ask"),
      assistant("recent answer"),
    ];
    const out = summarizeOldMessages(msgs);
    expect(out[0].role).toBe("user");
    expect(String(out[0].content)).toContain("[Earlier conversation summarized]");
    expect(out.some((m) => m.role === "user" && m.content === "recent ask")).toBe(true);
  });
});
