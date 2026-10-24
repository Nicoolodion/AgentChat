import type { ChatCompletionTool } from "openai/resources/chat/completions/completions";
import { describe, expect, it } from "vitest";

import { buildCharacterInstructions } from "@/lib/agent/character-prompt";
import { getAgentToolSchemas } from "@/lib/agent/tool-schemas";

const CHARACTER_TOOL_NAMES = [
  "character_validate",
  "character_lorebook_preview",
  "character_lorebook_audit",
  "character_apply",
];

const names = (schemas: ChatCompletionTool[]): string[] =>
  schemas
    .map((schema) => ("function" in schema ? schema.function.name : ""))
    .filter((name) => name.length > 0);

describe("character tool gating", () => {
  it("is absent by default (ordinary agent runs)", () => {
    const toolNames = names(getAgentToolSchemas(false, true, false, false));
    expect(toolNames.filter((name) => name.startsWith("character_"))).toEqual([]);
  });

  it("is present when the run opts into character tools", () => {
    const toolNames = names(getAgentToolSchemas(false, true, false, true));
    expect(toolNames).toEqual(expect.arrayContaining(CHARACTER_TOOL_NAMES));
  });
});

describe("buildCharacterInstructions", () => {
  it("documents the character tools and core guidance", () => {
    const prompt = buildCharacterInstructions();

    for (const toolName of CHARACTER_TOOL_NAMES) {
      expect(prompt).toContain(toolName);
    }
    expect(prompt).toContain("Character tools");
    expect(prompt).toContain("character_apply");
    expect(prompt).toContain("preserving unknown fields");
    expect(prompt).toContain("Avoid touching optional metadata fields");
    expect(prompt).toContain("first_mes");
    expect(prompt).toContain("Spoken sentences are wrapped"); // In-character formatting rules section exists
  });

  it("adds the current card snapshot and path when a card is provided", () => {
    const prompt = buildCharacterInstructions({
      cardPath: "output/aria.json",
      cardJson: '{"spec":"chara_card_v2","data":{"name":"Aria"}}',
    });

    expect(prompt).toContain("Current card snapshot");
    expect(prompt).toContain("output/aria.json");
    expect(prompt).toContain('"name":"Aria"');
    expect(prompt).toContain("Do NOT call `file_read` just to see it");
    expect(prompt).toContain("refreshed for every message");
    expect(prompt).not.toContain("edited it manually");
  });
});
