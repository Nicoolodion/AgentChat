import { describe, expect, it } from "vitest";

import {
  applyCharacterEdits,
  buildCharacterPromptSection,
  createEmptyCharacterCard,
  estimateTokens,
  parseCharacterCard,
  type CharacterLorebookSection,
  type CharacterSection,
} from "@/lib/character/card";

function sectionById(sections: CharacterSection[], id: string): CharacterSection {
  const section = sections.find((s) => s.id === id);
  if (!section) throw new Error(`missing section ${id}`);
  return section;
}

function lorebook(sections: CharacterSection[]): CharacterLorebookSection {
  const section = sectionById(sections, "lorebooks");
  if (section.kind !== "lorebook") throw new Error("expected lorebook");
  return section;
}

function pathOf(section: CharacterSection): (string | number)[] {
  return section.kind === "lorebook" ? section.entriesPath : section.path;
}

describe("parseCharacterCard", () => {
  it("targets the nested data object for Chara Card v2 files", () => {
    const card = parseCharacterCard({
      spec: "chara_card_v2",
      data: {
        name: "Aria",
        description: "A pilot.",
        alternate_greetings: ["Hi"],
        character_book: { name: "Book", entries: [] },
      },
    });

    expect(card.name).toBe("Aria");
    expect(pathOf(sectionById(card.sections, "description"))).toEqual([
      "data",
      "description",
    ]);
    expect(pathOf(sectionById(card.sections, "alternate_greetings"))).toEqual([
      "data",
      "alternate_greetings",
    ]);
    expect(sectionById(card.sections, "lorebooks")).toMatchObject({
      entriesPath: ["data", "character_book", "entries"],
    });
  });

  it("targets the root for legacy flat cards", () => {
    const card = parseCharacterCard({
      name: "Flat",
      description: "Root level.",
      mes_example: "Example.",
      character_book: { entries: [] },
    });

    expect(card.name).toBe("Flat");
    expect(sectionById(card.sections, "description")).toMatchObject({
      value: "Root level.",
      path: ["description"],
    });
    expect(pathOf(sectionById(card.sections, "mes_example"))).toEqual([
      "mes_example",
    ]);
    expect(sectionById(card.sections, "lorebooks")).toMatchObject({
      entriesPath: ["character_book", "entries"],
    });
  });

  it("exposes every Chara Card v2 field with friendly section metadata", () => {
    const card = parseCharacterCard({
      spec: "chara_card_v2",
      spec_version: "2.0",
      data: {
        name: "Aria",
        nickname: "Ari",
        description: "A pilot.",
        personality: "Calm.",
        backstory: "Born in space.",
        appearance: "Short hair.",
        scenario: "A cockpit.",
        first_mes: "Hello.",
        mes_example: "Example.",
        system_prompt: "Stay in character.",
        post_history_instructions: "Keep it short.",
        creator_notes: "Made for testing.",
        creator: "Tester",
        character_version: "1.2",
        alternate_greetings: ["Hi", "Hey"],
        group_only_greetings: ["Group hello"],
        tags: ["scifi", "pilot"],
        character_book: { name: "Lore", entries: [] },
      },
    });

    expect(card.spec).toBe("chara_card_v2");
    expect(card.specVersion).toBe("2.0");
    expect(card.nickname).toBe("Ari");
    expect(card.basePath).toEqual(["data"]);
    expect(card.sections.map((section) => section.id)).toEqual([
      "description",
      "personality",
      "backstory",
      "appearance",
      "scenario",
      "first_mes",
      "alternate_greetings",
      "group_only_greetings",
      "mes_example",
      "system_prompt",
      "post_history_instructions",
      "creator_notes",
      "creator",
      "character_version",
      "nickname",
      "tags",
      "lorebooks",
    ]);

    expect(sectionById(card.sections, "mes_example")).toMatchObject({
      value: "Example.",
      mono: true,
    });
    expect(sectionById(card.sections, "system_prompt")).toMatchObject({
      value: "Stay in character.",
      path: ["data", "system_prompt"],
    });
    expect(sectionById(card.sections, "nickname")).toMatchObject({
      value: "Ari",
      path: ["data", "nickname"],
    });
    expect(sectionById(card.sections, "alternate_greetings")).toMatchObject({
      itemLabel: "Greeting",
      addLabel: "Add greeting",
    });
    expect(sectionById(card.sections, "group_only_greetings")).toMatchObject({
      label: "Group-only Greetings",
      values: ["Group hello"],
      addLabel: "Add greeting",
    });
    expect(sectionById(card.sections, "tags")).toMatchObject({
      label: "Tags",
      values: ["scifi", "pilot"],
      itemLabel: "Tag",
      addLabel: "Add tag",
    });
  });

  it("parses the extended lorebook entry fields and book extensions", () => {
    const card = parseCharacterCard({
      spec: "chara_card_v2",
      spec_version: "2.0",
      data: {
        name: "Aria",
        character_book: {
          name: "Lore",
          extensions: { depth: 4 },
          entries: [
            {
              name: "Entry",
              keys: ["one"],
              secondary_keys: ["two"],
              content: "Body",
              enabled: true,
              constant: false,
              insertion_order: 7,
              priority: 3,
              comment: "Comment",
              selective: true,
              position: "before_char",
              depth: 2,
              probability: 75,
              case_sensitive: true,
              use_regex: true,
              role: "system",
              group: "group-a",
              automation_id: "auto-1",
              exclude_recursion: true,
              match_whole_words: true,
              extensions: { custom: 1 },
            },
          ],
        },
      },
    });

    const book = lorebook(card.sections);
    expect(book.bookName).toBe("Lore");
    expect(book.extensions).toEqual({ depth: 4 });
    expect(book.entries[0]).toMatchObject({
      index: 0,
      name: "Entry",
      keys: ["one"],
      secondaryKeys: ["two"],
      content: "Body",
      insertionOrder: 7,
      priority: 3,
      comment: "Comment",
      selective: true,
      position: "before_char",
      depth: 2,
      probability: 75,
      caseSensitive: true,
      useRegex: true,
      role: "system",
      group: "group-a",
      automationId: "auto-1",
      excludeRecursion: true,
      matchWholeWords: true,
      extensions: { custom: 1 },
    });
  });

  it("exposes the new sections at the root for flat legacy cards", () => {
    const card = parseCharacterCard({
      name: "Flat",
      nickname: "F",
      description: "Root.",
      group_only_greetings: ["Group"],
      tags: ["tag"],
      system_prompt: "System.",
    });

    expect(card.basePath).toEqual([]);
    expect(card.specVersion).toBe("");
    expect(sectionById(card.sections, "nickname")).toMatchObject({
      value: "F",
      path: ["nickname"],
    });
    expect(sectionById(card.sections, "tags")).toMatchObject({
      values: ["tag"],
      path: ["tags"],
    });
    expect(sectionById(card.sections, "group_only_greetings")).toMatchObject({
      values: ["Group"],
      path: ["group_only_greetings"],
    });
    expect(sectionById(card.sections, "system_prompt")).toMatchObject({
      value: "System.",
      path: ["system_prompt"],
    });
  });
});

describe("createEmptyCharacterCard", () => {
  it("defaults to Chara Card v2", () => {
    const empty = createEmptyCharacterCard("Aria");
    expect(empty).toMatchObject({
      spec: "chara_card_v2",
      spec_version: "2.0",
      data: {
        name: "Aria",
        alternate_greetings: [],
        group_only_greetings: [],
        tags: [],
      },
    });
    expect("assets" in (empty.data as Record<string, unknown>)).toBe(false);
  });

  it("emits a v3 envelope with an empty assets array for 3.0", () => {
    const empty = createEmptyCharacterCard("Aria", "3.0");
    expect(empty).toMatchObject({
      spec: "chara_card_v3",
      spec_version: "3.0",
      data: { name: "Aria", assets: [] },
    });

    const parsed = parseCharacterCard(empty);
    expect(parsed.spec).toBe("chara_card_v3");
    expect(parsed.specVersion).toBe("3.0");
    expect(parsed.name).toBe("Aria");
  });
});

describe("estimateTokens", () => {
  it("counts roughly four characters per token, rounded up", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("a")).toBe(1);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("x".repeat(400))).toBe(100);
  });
});

describe("applyCharacterEdits", () => {
  it("edits flat cards in place instead of creating a nested data object", () => {
    const raw = { name: "Flat", description: "old", custom_field: "keep" };
    const section = sectionById(parseCharacterCard(raw).sections, "description");

    const updated = applyCharacterEdits(raw, [
      { op: "set", path: pathOf(section), value: "new" },
    ]);

    expect(updated).toEqual({
      name: "Flat",
      description: "new",
      custom_field: "keep",
    });
    expect("data" in updated).toBe(false);

    const reparsed = parseCharacterCard(updated);
    expect(reparsed.name).toBe("Flat");
    expect(sectionById(reparsed.sections, "description")).toMatchObject({
      value: "new",
    });
  });

  it("creates a missing lorebook entries array when inserting", () => {
    const raw = { name: "No book" };
    const section = sectionById(parseCharacterCard(raw).sections, "lorebooks");
    if (section.kind !== "lorebook") throw new Error("expected lorebook");

    const updated = applyCharacterEdits(raw, [
      {
        op: "insert",
        path: section.entriesPath,
        index: Number.MAX_SAFE_INTEGER,
        value: { name: "First", keys: ["one"], content: "text" },
      },
    ]);

    expect(updated).toEqual({
      name: "No book",
      character_book: {
        entries: [{ name: "First", keys: ["one"], content: "text" }],
      },
    });
  });

  it("preserves unknown fields, extensions, assets and lorebook entry extras", () => {
    const raw = {
      spec: "chara_card_v3",
      spec_version: "3.0",
      unknown_root: { keep: true },
      data: {
        name: "Keep",
        description: "old",
        unknown_data: "keep",
        assets: [{ type: "icon", uri: "data:image/png;base64,AAAA" }],
        extensions: { foo: { bar: 1 } },
        character_book: {
          name: "Book",
          extensions: { book: 2 },
          entries: [
            {
              name: "Entry",
              keys: ["k"],
              content: "old",
              custom_entry: "keep",
              extensions: { entry: 3 },
            },
          ],
        },
      },
    };

    const parsed = parseCharacterCard(raw);
    const description = sectionById(parsed.sections, "description");
    const book = lorebook(parsed.sections);

    const updated = applyCharacterEdits(raw, [
      { op: "set", path: pathOf(description), value: "new" },
      {
        op: "set",
        path: [...book.entriesPath, 0, "content"],
        value: "new content",
      },
    ]);

    expect(updated).toMatchObject({
      unknown_root: { keep: true },
      data: {
        description: "new",
        unknown_data: "keep",
        assets: [{ type: "icon", uri: "data:image/png;base64,AAAA" }],
        extensions: { foo: { bar: 1 } },
        character_book: {
          extensions: { book: 2 },
          entries: [
            {
              content: "new content",
              custom_entry: "keep",
              extensions: { entry: 3 },
            },
          ],
        },
      },
    });
  });
});

describe("buildCharacterPromptSection", () => {
  it("renders a compact header, fenced JSON and edit notes", () => {
    const raw = {
      spec: "chara_card_v2",
      spec_version: "2.0",
      data: {
        name: "Aria",
        description: "A pilot.",
        first_mes: "Hello.",
        assets: [{ type: "icon", uri: "data:image/png;base64,AAAA" }],
        extensions: { keep: true },
      },
    };
    const out = buildCharacterPromptSection({
      path: "output/aria.json",
      text: JSON.stringify(raw),
      raw,
    });
    expect(out).toContain("output/aria.json");
    expect(out).toContain("Aria");
    expect(out).toContain("```");
  });
});

describe("setAtPath hardening", () => {
  it("ignores __proto__/constructor/prototype segments", () => {
    const card: Record<string, unknown> = { data: { name: "Aria" } };
    applyCharacterEdits(card, [
      { op: "set", path: ["data", "__proto__", "polluted"], value: "yes" },
      { op: "set", path: ["constructor", "prototype", "polluted2"], value: "yes" },
    ]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted2).toBeUndefined();
    expect(card.data).toEqual({ name: "Aria" });
  });

  it("does not allocate a huge array for an absurd index", () => {
    const card: Record<string, unknown> = { data: { alternate_greetings: [] } };
    applyCharacterEdits(card, [
      {
        op: "set",
        path: ["data", "alternate_greetings", 1_000_000_000],
        value: "x",
      },
    ]);
    const list = (card.data as { alternate_greetings: unknown[] }).alternate_greetings;
    expect(Array.isArray(list)).toBe(true);
    expect(list.length).toBeLessThan(100_000);
  });
});
