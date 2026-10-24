import { describe, expect, it } from "vitest";

import {
  diffCharacterCards,
  validateCharacterCard,
  type CharacterChange,
} from "@/lib/character/card";

function entry(
  name: string,
  content: string,
  extra: Record<string, unknown> = {}
) {
  return {
    name,
    keys: [name.toLowerCase()],
    content,
    enabled: true,
    constant: false,
    insertion_order: 1,
    ...extra,
  };
}

function card(data: Record<string, unknown>) {
  return {
    spec: "chara_card_v2",
    spec_version: "2.0",
    data: {
      name: "Aria",
      description: "Old",
      personality: "Calm.",
      scenario: "A cockpit.",
      first_mes: "Hello.",
      mes_example: "<START>",
      alternate_greetings: ["one"],
      tags: ["a"],
      character_book: {
        name: "Lore",
        entries: [entry("Dragon", "Old lore")],
      },
      ...data,
    },
  };
}

function changeFor(
  changes: CharacterChange[],
  sectionId: string
): CharacterChange | undefined {
  return changes.find((change) => change.sectionId === sectionId);
}

describe("diffCharacterCards", () => {
  it("reports text, list and lorebook changes with a human summary", () => {
    const before = card({});
    const after = card({
      description: "Old and new",
      alternate_greetings: ["one", "two"],
      tags: ["a", "b"],
      character_book: {
        name: "Lore",
        entries: [
          entry("Dragon", "New lore"),
          entry("Elf", "Elves", { insertion_order: 2 }),
        ],
      },
    });

    const report = diffCharacterCards(before, after);

    const description = changeFor(report.changes, "description");
    expect(description).toMatchObject({
      label: "Description",
      kind: "text",
      change: "modified",
      beforePreview: "Old",
      afterPreview: "Old and new",
    });

    const greetings = changeFor(report.changes, "alternate_greetings");
    expect(greetings).toMatchObject({
      kind: "list",
      change: "added",
      added: 1,
      removed: 0,
    });

    const tags = changeFor(report.changes, "tags");
    expect(tags).toMatchObject({ change: "added", added: 1, removed: 0 });

    const lorebook = changeFor(report.changes, "lorebooks");
    expect(lorebook).toMatchObject({
      kind: "lorebook",
      change: "modified",
      added: 1,
      removed: 0,
    });
    expect(lorebook?.entryChanges).toEqual([
      { index: 0, name: "Dragon", change: "modified", fields: ["content"] },
      { index: 1, name: "Elf", change: "added" },
    ]);

    expect(report.summary).toBe(
      "Description updated (+8 chars); Alternative Greetings: 1 added; Tags: 1 added; Lorebooks: 1 entry added, 1 entry updated"
    );
    expect(report.charsAfter).toBe(validateCharacterCard(after).stats.chars);
    expect(report.approxTokensBefore).toBe(
      validateCharacterCard(before).stats.approxTokens
    );
    expect(report.approxTokensAfter).toBe(
      validateCharacterCard(after).stats.approxTokens
    );
    expect(report.health).toEqual(validateCharacterCard(after));
  });

  it("reports added and removed text and list entries", () => {
    const before = card({ description: "Old", alternate_greetings: ["one"] });
    const after = card({
      description: "",
      alternate_greetings: [],
      first_mes: "Fresh",
    });

    const report = diffCharacterCards(before, after);

    expect(changeFor(report.changes, "description")).toMatchObject({
      change: "removed",
    });
    expect(changeFor(report.changes, "alternate_greetings")).toMatchObject({
      change: "removed",
      added: 0,
      removed: 1,
    });
    expect(changeFor(report.changes, "first_mes")).toMatchObject({
      change: "modified",
    });
    expect(report.summary).toContain("Description cleared");
    expect(report.summary).toContain("Alternative Greetings: 1 removed");
  });

  it("reports meta changes for name, spec and spec version", () => {
    const before = card({});
    const after = {
      ...card({ name: "Aria II" }),
      spec: "chara_card_v3",
      spec_version: "3.0",
      data: { ...card({ name: "Aria II" }).data, assets: [] },
    };

    const report = diffCharacterCards(before, after);
    const meta = report.changes.filter((change) => change.kind === "meta");

    expect(meta.map((change) => change.label)).toEqual([
      "Name",
      "Spec",
      "Spec Version",
    ]);
    expect(report.summary).toBe(
      'Name changed to "Aria II"; Spec changed to chara_card_v3; Spec version changed to 3.0'
    );
  });

  it("uses the after-card health and validates errors", () => {
    const report = diffCharacterCards(card({}), card({ description: "" }));

    expect(report.health.ok).toBe(false);
    expect(report.health.errors).toBeGreaterThanOrEqual(1);
    expect(report.health.score).toBeLessThan(100);
    expect(report.health.issues.map((issue) => issue.id)).toContain(
      "description-empty"
    );
  });

  it("truncates previews at 240 characters", () => {
    const report = diffCharacterCards(
      card({ description: "a".repeat(300) }),
      card({ description: "b".repeat(300) })
    );

    const description = changeFor(report.changes, "description");
    expect(description?.beforePreview).toHaveLength(241);
    expect(description?.beforePreview?.endsWith("…")).toBe(true);
    expect(description?.afterPreview).toHaveLength(241);
  });

  it("returns a no-change report when nothing differs", () => {
    const report = diffCharacterCards(card({}), card({}));
    expect(report.changes).toEqual([]);
    expect(report.summary).toBe("No changes.");
    expect(report.charsBefore).toBe(report.charsAfter);
  });
});
