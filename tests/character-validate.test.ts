import { describe, expect, it } from "vitest";

import {
  validateCharacterCard,
  type CharacterHealth,
  type CharacterIssue,
} from "@/lib/character/card";

function issueIds(health: CharacterHealth): string[] {
  return health.issues.map((issue) => issue.id);
}

function findIssue(
  health: CharacterHealth,
  id: string
): CharacterIssue | undefined {
  return health.issues.find((issue) => issue.id === id);
}

function cleanCard(overrides: Record<string, unknown> = {}) {
  return {
    spec: "chara_card_v2",
    spec_version: "2.0",
    data: {
      name: "Aria",
      description: "A pilot.",
      personality: "Calm.",
      scenario: "A cockpit.",
      first_mes: "Hello.",
      mes_example: "<START>",
      ...overrides,
    },
  };
}

describe("validateCharacterCard", () => {
  it("returns a clean bill of health for a complete card", () => {
    const health = validateCharacterCard(cleanCard());

    expect(health.ok).toBe(true);
    expect(health.errors).toBe(0);
    expect(health.warnings).toBe(0);
    expect(health.score).toBe(100);
    expect(issueIds(health)).toContain("no-lorebook-entries");
    expect(issueIds(health)).toContain("no-alternate-greetings");
  });

  it("reports errors for empty core fields, empty entries and duplicate names", () => {
    const health = validateCharacterCard({
      spec: "chara_card_v2",
      data: {
        name: "",
        description: "",
        first_mes: "",
        personality: "Calm.",
        scenario: "A cockpit.",
        mes_example: "<START>",
        character_book: {
          entries: [
            { name: "Dragon", keys: ["dragon"], content: "" },
            { name: "dragon", keys: ["wyrm"], content: "Body" },
          ],
        },
      },
    });

    expect(health.ok).toBe(false);
    expect(health.errors).toBe(5);
    expect(health.warnings).toBe(1);
    expect(health.score).toBe(20);
    expect(issueIds(health)).toEqual(
      expect.arrayContaining([
        "name-empty",
        "description-empty",
        "first-mes-empty",
        "lorebook-empty-content-0",
        "lorebook-duplicate-name-0",
        "spec-version-missing",
      ])
    );

    const duplicate = findIssue(health, "lorebook-duplicate-name-0");
    expect(duplicate?.severity).toBe("error");
    expect(duplicate?.entryIndex).toBe(1);
  });

  it("reports every warning rule", () => {
    const health = validateCharacterCard({
      spec: "chara_card_v2",
      data: {
        name: "N".repeat(81),
        description: "D",
        first_mes: "F",
        personality: "",
        scenario: "",
        mes_example: "",
        tags: ["Tag", "tag"],
        character_book: {
          entries: [
            { name: "No keys", keys: [], content: "A" },
            {
              name: "Secondary only",
              keys: [],
              secondary_keys: ["secondary"],
              content: "B",
            },
            { name: "Dup A", keys: ["Dragon"], content: "C" },
            { name: "Dup B", keys: ["dragon"], content: "D" },
            {
              name: "Disabled constant",
              keys: [],
              content: "E",
              enabled: false,
              constant: true,
            },
            {
              name: "Bad regex",
              keys: ["("],
              content: "F",
              use_regex: true,
            },
          ],
        },
      },
    });

    expect(health.ok).toBe(true);
    expect(health.errors).toBe(0);
    expect(health.warnings).toBe(12);
    expect(health.score).toBe(40);
    expect(issueIds(health)).toEqual(
      expect.arrayContaining([
        "name-too-long",
        "spec-version-missing",
        "lorebook-missing-keys-0",
        "lorebook-missing-keys-1",
        "lorebook-secondary-without-primary-1",
        "lorebook-duplicate-key-2",
        "lorebook-disabled-constant-4",
        "lorebook-invalid-regex-5",
        "duplicate-tag-tag",
      ])
    );
  });

  it("computes per-section stats, lorebook counts and greeting count", () => {
    const health = validateCharacterCard(
      cleanCard({
        description: "d".repeat(400),
        alternate_greetings: ["one", "two"],
        group_only_greetings: ["group"],
        character_book: {
          entries: [
            { name: "Active", keys: ["a"], content: "aaaa" },
            { name: "Off", keys: ["b"], content: "bbbb", enabled: false },
            { name: "Constant", keys: [], content: "cc", constant: true },
          ],
        },
      })
    );

    const description = health.stats.sections.find(
      (section) => section.id === "description"
    );
    expect(description).toEqual({
      id: "description",
      label: "Description",
      chars: 400,
      approxTokens: 100,
    });
    expect(health.stats.lorebookEntries).toBe(3);
    expect(health.stats.activeLorebookEntries).toBe(2);
    expect(health.stats.greetingCount).toBe(3);
    expect(health.stats.approxTokens).toBe(
      Math.ceil(health.stats.chars / 4)
    );
  });

  it("does not emit token-size warnings", () => {
    const health = validateCharacterCard(
      cleanCard({
        description: "d".repeat(20_000),
        backstory: "b".repeat(20_000),
        alternate_greetings: ["g".repeat(5_000)],
      })
    );

    expect(issueIds(health).some((id) => id.includes("token"))).toBe(false);
  });

  it("never returns a negative score", () => {
    const health = validateCharacterCard({});
    expect(health.score).toBeGreaterThanOrEqual(0);
    expect(health.ok).toBe(false);
  });
});
