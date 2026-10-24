import {
  estimateTokens,
  parseCharacterCard,
  type CharacterLoreEntry,
} from "@/lib/character/card";

export type LorebookActivation = {
  index: number;
  name: string;
  reason: "constant" | "primary" | "secondary";
  matchedKeys: string[];
  content: string;
  approxTokens: number;
  insertionOrder: number;
};

export type LorebookPreview = {
  activated: LorebookActivation[];
  skipped: Array<{ index: number; name: string; reason: string }>;
  text: string;
  approxTokens: number;
  totalEntries: number;
};

export type LorebookAudit = {
  duplicateKeys: Array<{ key: string; entries: number[] }>;
  entriesMissingKeys: number[];
  emptyContent: number[];
  constantEntries: number[];
  secondaryWithoutPrimary: number[];
  totalTokens: number;
  perEntry: Array<{ index: number; name: string; tokens: number; keys: number }>;
};

function isWordChar(char: string): boolean {
  return /[A-Za-z0-9_]/.test(char);
}

function literalMatch(
  key: string,
  sample: string,
  caseSensitive: boolean,
  wholeWords: boolean
): boolean {
  if (!key) return false;
  const haystack = caseSensitive ? sample : sample.toLowerCase();
  const needle = caseSensitive ? key : key.toLowerCase();
  if (!wholeWords) return haystack.includes(needle);

  let start = 0;
  for (;;) {
    const index = haystack.indexOf(needle, start);
    if (index < 0) return false;
    const before = index === 0 ? "" : haystack[index - 1];
    const after = haystack[index + needle.length] ?? "";
    if (!isWordChar(before) && !isWordChar(after)) return true;
    start = index + Math.max(1, needle.length);
  }
}

function keyMatches(entry: CharacterLoreEntry, key: string, sampleText: string): boolean {
  if (!key) return false;

  if (entry.useRegex) {
    const flags = entry.caseSensitive ? "" : "i";
    const pattern = entry.matchWholeWords
      ? `(?<!\\w)(?:${key})(?!\\w)`
      : key;
    try {
      return new RegExp(pattern, flags).test(sampleText);
    } catch {
      try {
        return new RegExp(key, flags).test(sampleText);
      } catch {
        return literalMatch(key, sampleText, entry.caseSensitive, entry.matchWholeWords);
      }
    }
  }

  return literalMatch(key, sampleText, entry.caseSensitive, entry.matchWholeWords);
}

function lorebookEntries(raw: unknown): CharacterLoreEntry[] {
  const section = parseCharacterCard(raw).sections.find(
    (candidate) => candidate.kind === "lorebook"
  );
  return section && section.kind === "lorebook" ? section.entries : [];
}

export function previewLorebookActivation(
  raw: unknown,
  sampleText: string
): LorebookPreview {
  const entries = lorebookEntries(raw);
  const activated: LorebookActivation[] = [];
  const skipped: Array<{ index: number; name: string; reason: string }> = [];

  for (const entry of entries) {
    if (!entry.enabled) {
      skipped.push({ index: entry.index, name: entry.name, reason: "disabled" });
      continue;
    }

    if (entry.constant) {
      activated.push({
        index: entry.index,
        name: entry.name,
        reason: "constant",
        matchedKeys: [],
        content: entry.content,
        approxTokens: estimateTokens(entry.content),
        insertionOrder: entry.insertionOrder,
      });
      continue;
    }

    if (entry.keys.length === 0) {
      skipped.push({
        index: entry.index,
        name: entry.name,
        reason: "no primary keys",
      });
      continue;
    }

    const matchedPrimary = entry.keys.filter((key) =>
      keyMatches(entry, key, sampleText)
    );
    if (matchedPrimary.length === 0) {
      skipped.push({
        index: entry.index,
        name: entry.name,
        reason: "primary keys did not match",
      });
      continue;
    }

    if (entry.secondaryKeys.length > 0) {
      const matchedSecondary = entry.secondaryKeys.filter((key) =>
        keyMatches(entry, key, sampleText)
      );
      if (matchedSecondary.length !== entry.secondaryKeys.length) {
        skipped.push({
          index: entry.index,
          name: entry.name,
          reason: "secondary keys did not match",
        });
        continue;
      }

      activated.push({
        index: entry.index,
        name: entry.name,
        reason: "secondary",
        matchedKeys: [...matchedPrimary, ...matchedSecondary],
        content: entry.content,
        approxTokens: estimateTokens(entry.content),
        insertionOrder: entry.insertionOrder,
      });
      continue;
    }

    activated.push({
      index: entry.index,
      name: entry.name,
      reason: "primary",
      matchedKeys: matchedPrimary,
      content: entry.content,
      approxTokens: estimateTokens(entry.content),
      insertionOrder: entry.insertionOrder,
    });
  }

  activated.sort(
    (a, b) => a.insertionOrder - b.insertionOrder || a.index - b.index
  );

  const text = activated.map((entry) => entry.content).join("\n\n");

  return {
    activated,
    skipped,
    text,
    approxTokens: estimateTokens(text),
    totalEntries: entries.length,
  };
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

export function auditLorebook(raw: unknown): LorebookAudit {
  const entries = lorebookEntries(raw);

  const duplicateKeys: Array<{ key: string; entries: number[] }> = [];
  const keyGroups = new Map<string, { key: string; entries: number[] }>();

  for (const entry of entries) {
    for (const key of entry.keys) {
      const normalized = normalizeKey(key);
      if (!normalized) continue;
      const group = keyGroups.get(normalized);
      if (group) {
        if (!group.entries.includes(entry.index)) group.entries.push(entry.index);
      } else {
        keyGroups.set(normalized, {
          key: key.trim(),
          entries: [entry.index],
        });
      }
    }
  }

  for (const group of keyGroups.values()) {
    if (group.entries.length > 1) duplicateKeys.push(group);
  }

  return {
    duplicateKeys,
    entriesMissingKeys: entries
      .filter((entry) => entry.keys.length === 0)
      .map((entry) => entry.index),
    emptyContent: entries
      .filter((entry) => !entry.content.trim())
      .map((entry) => entry.index),
    constantEntries: entries
      .filter((entry) => entry.constant)
      .map((entry) => entry.index),
    secondaryWithoutPrimary: entries
      .filter((entry) => entry.secondaryKeys.length > 0 && entry.keys.length === 0)
      .map((entry) => entry.index),
    totalTokens: entries.reduce(
      (total, entry) => total + estimateTokens(entry.content),
      0
    ),
    perEntry: entries.map((entry) => ({
      index: entry.index,
      name: entry.name,
      tokens: estimateTokens(entry.content),
      keys: entry.keys.length,
    })),
  };
}
