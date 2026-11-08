import { describe, expect, it } from "vitest";

import { isPlaceholderChatTitle, sanitizeGeneratedTitle } from "@/lib/providers";

describe("sanitizeGeneratedTitle", () => {
  it("strips quotes and boilerplate prefixes", () => {
    expect(sanitizeGeneratedTitle('"Debugging React Hooks"')).toBe("Debugging React Hooks");
    expect(sanitizeGeneratedTitle("Title: Fix the login form")).toBe("Fix the login form");
    expect(sanitizeGeneratedTitle("### Chat title - Docker Compose setup")).toBe(
      "Docker Compose setup",
    );
  });

  it("uses only the first non-empty line", () => {
    expect(sanitizeGeneratedTitle("\n\n  Plan a trip to Japan\nMore words here")).toBe(
      "Plan a trip to Japan",
    );
  });

  it("trims trailing punctuation and caps very long titles", () => {
    expect(sanitizeGeneratedTitle("Fix the failing tests.")).toBe("Fix the failing tests");
    expect(sanitizeGeneratedTitle("one two three four five six seven eight nine ten eleven twelve thirteen")).toBe(
      "one two three four five six seven eight nine ten eleven twelve",
    );
  });

  it("rejects placeholders and unusable output", () => {
    expect(sanitizeGeneratedTitle("New chat")).toBe("");
    expect(sanitizeGeneratedTitle("")).toBe("");
    expect(sanitizeGeneratedTitle("a")).toBe("");
  });
});

describe("isPlaceholderChatTitle", () => {
  it("detects the default and empty titles", () => {
    expect(isPlaceholderChatTitle("New chat")).toBe(true);
    expect(isPlaceholderChatTitle(" new chat ")).toBe(true);
    expect(isPlaceholderChatTitle(undefined)).toBe(true);
    expect(isPlaceholderChatTitle("Debugging React Hooks")).toBe(false);
  });
});
