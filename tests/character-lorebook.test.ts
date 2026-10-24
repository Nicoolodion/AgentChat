import { describe, expect, it } from "vitest";

import { auditLorebook, previewLorebookActivation } from "@/lib/character/lorebook";

function card(entries: Array<Record<string, unknown>>) {
  return {
    spec: "chara_card_v2",
    spec_version: "2.0",
    data: {
      name: "Aria",
      description: "A pilot.",
      first_mes: "Hello.",
      character_book: { name: "Book", entries },
    },
  };
}

const ENTRIES: Array<Record<string, unknown>> = [
  {
    name: "Constant",
    keys: [],
    content: "Const",
    constant: true,
    insertion_order: 3,
  },
  {
    name: "Dragon",
    keys: ["dragon"],
    content: "Dragons",
    insertion_order: 2,
  },
  {
    name: "Elf",
    keys: ["elf"],
    content: "Elves",
    insertion_order: 1,
  },
  {
    name: "Fire",
    keys: ["dragon"],
    secondary_keys: ["fire", "burn"],
    content: "Fire",
    insertion_order: 4,
  },
  {
    name: "Sword",
    keys: ["sword"],
    secondary_keys: ["flame", "steel"],
    content: "Sword",
    insertion_order: 0,
  },
  {
    name: "Regex",
    keys: ["drac(on|onic)"],
    content: "Regex",
    use_regex: true,
    insertion_order: 5,
  },
  {
    name: "Case",
    keys: ["Dragon"],
    content: "Case",
    case_sensitive: true,
    insertion_order: 6,
  },
  {
    name: "Disabled",
    keys: ["dragon"],
    content: "Off",
    enabled: false,
    insertion_order: 0,
  },
  {
    name: "Whole",
    keys: ["cat"],
    content: "Cat",
    match_whole_words: true,
    insertion_order: 7,
  },
  {
    name: "Disabled constant",
    keys: [],
    content: "CO",
    constant: true,
    enabled: false,
    insertion_order: 8,
  },
];

describe("previewLorebookActivation", () => {
  it("activates constants and primary matches, honours secondary AND matching and sorts by insertion order", () => {
    const preview = previewLorebookActivation(
      card(ENTRIES),
      "A dragon with a sword. fire and flames and steel. draconic concatenate."
    );

    expect(preview.totalEntries).toBe(10);
    expect(preview.activated.map((entry) => entry.name)).toEqual([
      "Sword",
      "Dragon",
      "Constant",
      "Regex",
    ]);
    expect(
      preview.activated.map((entry) => ({ name: entry.name, reason: entry.reason }))
    ).toEqual([
      { name: "Sword", reason: "secondary" },
      { name: "Dragon", reason: "primary" },
      { name: "Constant", reason: "constant" },
      { name: "Regex", reason: "primary" },
    ]);
    expect(preview.activated[0].matchedKeys).toEqual(["sword", "flame", "steel"]);
    expect(preview.activated[1].matchedKeys).toEqual(["dragon"]);
    expect(preview.text).toBe("Sword\n\nDragons\n\nConst\n\nRegex");
    expect(preview.approxTokens).toBe(
      Math.ceil(preview.text.length / 4)
    );
    expect(preview.skipped).toEqual(
      expect.arrayContaining([
        { index: 2, name: "Elf", reason: "primary keys did not match" },
        { index: 3, name: "Fire", reason: "secondary keys did not match" },
        { index: 6, name: "Case", reason: "primary keys did not match" },
        { index: 7, name: "Disabled", reason: "disabled" },
        { index: 8, name: "Whole", reason: "primary keys did not match" },
        { index: 9, name: "Disabled constant", reason: "disabled" },
      ])
    );
  });

  it("treats case sensitivity and whole-word matching correctly", () => {
    const caseSensitive = previewLorebookActivation(
      card([{ name: "Case", keys: ["Dragon"], content: "x", case_sensitive: true }]),
      "dragon"
    );
    expect(caseSensitive.activated).toHaveLength(0);

    const wholeWord = previewLorebookActivation(
      card([{ name: "Whole", keys: ["cat"], content: "x", match_whole_words: true }]),
      "concatenate"
    );
    expect(wholeWord.activated).toHaveLength(0);

    const wholeWordHit = previewLorebookActivation(
      card([{ name: "Whole", keys: ["cat"], content: "x", match_whole_words: true }]),
      "a cat sat"
    );
    expect(wholeWordHit.activated).toHaveLength(1);
  });

  it("falls back to literal matching for invalid regex keys", () => {
    const preview = previewLorebookActivation(
      card([{ name: "Bad", keys: ["("], content: "x", use_regex: true }]),
      "a ( b"
    );
    expect(preview.activated).toHaveLength(1);
    expect(preview.activated[0].matchedKeys).toEqual(["("]);
  });

  it("skips entries with no primary keys when they are not constant", () => {
    const preview = previewLorebookActivation(
      card([{ name: "Empty", keys: [], content: "x" }]),
      "anything"
    );
    expect(preview.activated).toHaveLength(0);
    expect(preview.skipped).toEqual([
      { index: 0, name: "Empty", reason: "no primary keys" },
    ]);
  });
});

describe("auditLorebook", () => {
  it("reports duplicate keys, missing keys, empty content and token totals", () => {
    const audit = auditLorebook(
      card([
        { name: "A", keys: ["Dragon", "Sky"], content: "content" },
        {
          name: "B",
          keys: ["dragon"],
          secondary_keys: ["x"],
          content: "",
        },
        {
          name: "C",
          keys: [],
          secondary_keys: ["y"],
          content: "abc",
          constant: true,
        },
        { name: "D", keys: ["Sky"], content: "12345" },
      ])
    );

    expect(audit.duplicateKeys).toEqual([
      { key: "Dragon", entries: [0, 1] },
      { key: "Sky", entries: [0, 3] },
    ]);
    expect(audit.entriesMissingKeys).toEqual([2]);
    expect(audit.emptyContent).toEqual([1]);
    expect(audit.constantEntries).toEqual([2]);
    expect(audit.secondaryWithoutPrimary).toEqual([2]);
    expect(audit.totalTokens).toBe(5);
    expect(audit.perEntry).toEqual([
      { index: 0, name: "A", tokens: 2, keys: 2 },
      { index: 1, name: "B", tokens: 0, keys: 1 },
      { index: 2, name: "C", tokens: 1, keys: 0 },
      { index: 3, name: "D", tokens: 2, keys: 1 },
    ]);
  });

  it("returns empty collections for a card without lorebook entries", () => {
    const audit = auditLorebook(card([]));
    expect(audit).toEqual({
      duplicateKeys: [],
      entriesMissingKeys: [],
      emptyContent: [],
      constantEntries: [],
      secondaryWithoutPrimary: [],
      totalTokens: 0,
      perEntry: [],
    });
  });
});
