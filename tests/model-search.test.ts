import { describe, expect, it } from "vitest";

import { filterModelsByQuery, matchesModelTokens } from "@/lib/model-search";

const models = [
  {
    id: "cmd:deepseek/deepseek-v4-flash",
    displayName: "DeepSeek V4 Flash",
    provider: "CommandCode",
    source: "commandcode",
  },
  {
    id: "moonshotai/kimi-k2.7-flash",
    displayName: "Kimi K2.7 Flash",
    provider: "Moonshot AI",
    source: "nanogpt",
  },
  { id: "gpt-4o", displayName: "GPT-4o", provider: "OpenAI", source: "nanogpt" },
];

describe("filterModelsByQuery", () => {
  it("returns everything for an empty or whitespace query", () => {
    expect(filterModelsByQuery(models, "")).toEqual(models);
    expect(filterModelsByQuery(models, "   ")).toEqual(models);
  });

  it("matches ids case-insensitively", () => {
    expect(filterModelsByQuery(models, "KIMI").map((m) => m.id)).toEqual([
      "moonshotai/kimi-k2.7-flash",
    ]);
  });

  it("matches prefixed ids", () => {
    expect(filterModelsByQuery(models, "cmd:deepseek").map((m) => m.id)).toEqual([
      "cmd:deepseek/deepseek-v4-flash",
    ]);
  });

  it("matches display names and provider/source labels", () => {
    expect(filterModelsByQuery(models, "v4 flash").map((m) => m.id)).toEqual([
      "cmd:deepseek/deepseek-v4-flash",
    ]);
    expect(filterModelsByQuery(models, "commandcode").map((m) => m.id)).toEqual([
      "cmd:deepseek/deepseek-v4-flash",
    ]);
    expect(filterModelsByQuery(models, "nanogpt").map((m) => m.id)).toEqual([
      "moonshotai/kimi-k2.7-flash",
      "gpt-4o",
    ]);
  });

  it("requires every term, in any order and across fields", () => {
    expect(filterModelsByQuery(models, "flash kimi").map((m) => m.id)).toEqual([
      "moonshotai/kimi-k2.7-flash",
    ]);
    expect(filterModelsByQuery(models, "kimi nanogpt").map((m) => m.id)).toEqual([
      "moonshotai/kimi-k2.7-flash",
    ]);
    expect(filterModelsByQuery(models, "kimi openai")).toEqual([]);
  });

  it("returns no rows when nothing matches", () => {
    expect(filterModelsByQuery(models, "no-such-model")).toEqual([]);
  });
});

describe("matchesModelTokens", () => {
  it("treats an empty token list as a match", () => {
    expect(matchesModelTokens(models[0], [])).toBe(true);
  });

  it("matches on the source field", () => {
    expect(matchesModelTokens(models[0], ["commandcode"])).toBe(true);
    expect(matchesModelTokens(models[0], ["nanogpt"])).toBe(false);
  });

  it("is safe for models without optional fields", () => {
    expect(matchesModelTokens({ id: "bare-model" }, ["bare"])).toBe(true);
    expect(matchesModelTokens({ id: "bare-model" }, ["openai"])).toBe(false);
  });
});
