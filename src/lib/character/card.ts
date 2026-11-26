export type CharacterTextSection = {
  id: string;
  label: string;
  kind: "text";
  value: string;
  path: (string | number)[];
  description?: string;
  mono?: boolean;
  rows?: number;
};

export type CharacterListSection = {
  id: string;
  label: string;
  kind: "list";
  values: string[];
  path: (string | number)[];
  itemLabel?: string;
  addLabel?: string;
  emptyLabel?: string;
};

export type CharacterLoreEntry = {
  index: number;
  name: string;
  keys: string[];
  secondaryKeys: string[];
  content: string;
  enabled: boolean;
  constant: boolean;
  insertionOrder: number;
  priority: number;
  comment: string;
  selective: boolean;
  position: string | number | null;
  depth: number | null;
  probability: number | null;
  caseSensitive: boolean;
  useRegex: boolean;
  role: string | null;
  group: string;
  automationId: string;
  excludeRecursion: boolean;
  matchWholeWords: boolean;
  extensions: Record<string, unknown> | null;
};

export type CharacterLorebookSection = {
  id: "lorebooks";
  label: string;
  kind: "lorebook";
  bookName: string;
  entries: CharacterLoreEntry[];
  entriesPath: (string | number)[];
  extensions: Record<string, unknown> | null;
};

export type CharacterSection =
  | CharacterTextSection
  | CharacterListSection
  | CharacterLorebookSection;

export type ParsedCharacterCard = {
  spec: string;
  specVersion: string;
  name: string;
  nickname: string;
  sections: CharacterSection[];
  basePath: (string | number)[];
};

export type CharacterEdit =
  | { op: "set"; path: (string | number)[]; value: unknown }
  | { op: "insert"; path: (string | number)[]; index: number; value: unknown }
  | { op: "remove"; path: (string | number)[]; index: number }
  | { op: "replace"; card: Record<string, unknown> };

// ── Path helpers ─────────────────────────────────────────────────────────────

function isArrayIndexKey(key: string | number): boolean {
  if (typeof key === "number") return Number.isInteger(key) && key >= 0;
  return /^\d+$/.test(key);
}

function toIndex(key: string | number): number | null {
  if (typeof key === "number") {
    return Number.isInteger(key) && key >= 0 ? key : null;
  }
  return /^\d+$/.test(key) ? Number(key) : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnsafeKey(key: string | number): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

export function getAtPath(obj: unknown, path: (string | number)[]): unknown {
  let current: unknown = obj;
  for (const key of path) {
    if (isUnsafeKey(key)) return undefined;
    if (Array.isArray(current)) {
      const index = toIndex(key);
      if (index === null) return undefined;
      current = current[index];
    } else if (isPlainObject(current)) {
      current = current[String(key)];
    } else {
      return undefined;
    }
    if (current === undefined) return undefined;
  }
  return current;
}

export function setAtPath(
  obj: Record<string, unknown>,
  path: (string | number)[],
  value: unknown
): void {
  if (path.length === 0) return;

  let current: unknown = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i];
    const nextKey = path[i + 1];
    if (isUnsafeKey(key)) return;

    if (Array.isArray(current)) {
      const index = toIndex(key);
      if (index === null) return;
      let next = current[index];
      if (!Array.isArray(next) && !isPlainObject(next)) {
        next = isArrayIndexKey(nextKey) ? [] : {};
        current[index] = next;
      }
      current = next;
    } else if (isPlainObject(current)) {
      const prop = String(key);
      let next = Object.prototype.hasOwnProperty.call(current, prop) ? current[prop] : undefined;
      if (!Array.isArray(next) && !isPlainObject(next)) {
        next = isArrayIndexKey(nextKey) ? [] : {};
        current[prop] = next;
      }
      current = next;
    } else {
      return;
    }
  }

  const lastKey = path[path.length - 1];
  if (isUnsafeKey(lastKey)) return;
  if (Array.isArray(current)) {
    const index = toIndex(lastKey);
    if (index === null) return;
    // Grow only up to the target index; a huge attacker-supplied index must not
    // allocate a giant sparse array (or loop billions of times).
    const maxGrow = current.length + 10_000;
    if (index > maxGrow) return;
    while (current.length < index) current.push(null);
    current[index] = value;
  } else if (isPlainObject(current)) {
    current[String(lastKey)] = value;
  }
}

// ── Parsing ──────────────────────────────────────────────────────────────────

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function readNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readPosition(value: unknown): string | number | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

function readString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function readExtensions(value: unknown): Record<string, unknown> | null {
  return isPlainObject(value) ? value : null;
}

type CardEnvelope = {
  root: Record<string, unknown>;
  data: Record<string, unknown>;
  basePath: (string | number)[];
  spec: string;
  specVersion: string;
};

function readEnvelope(raw: unknown): CardEnvelope {
  const root = isPlainObject(raw) ? raw : {};
  const nested = isPlainObject(root.data);
  const data = nested ? (root.data as Record<string, unknown>) : root;
  const basePath: (string | number)[] = nested ? ["data"] : [];
  const spec = readString(root.spec, "chara_card_v2");
  const specVersion = readString(
    root.spec_version,
    readString(data.spec_version, "")
  );
  return { root, data, basePath, spec, specVersion };
}

type TextSectionDef = {
  id: string;
  label: string;
  key: string;
  description?: string;
  mono?: boolean;
  rows?: number;
};

type ListSectionDef = {
  id: string;
  label: string;
  key: string;
  itemLabel?: string;
  addLabel?: string;
  emptyLabel?: string;
};

const CORE_TEXT_SECTIONS: TextSectionDef[] = [
  { id: "description", label: "Description", key: "description" },
  { id: "personality", label: "Personality", key: "personality" },
  { id: "backstory", label: "Backstory", key: "backstory" },
  { id: "appearance", label: "Appearance", key: "appearance" },
  { id: "scenario", label: "Scenario", key: "scenario" },
  { id: "first_mes", label: "First Message", key: "first_mes" },
];

const EXTRA_TEXT_SECTIONS: TextSectionDef[] = [
  {
    id: "mes_example",
    label: "Example Dialogue",
    key: "mes_example",
    mono: true,
    rows: 8,
  },
  {
    id: "system_prompt",
    label: "System Prompt",
    key: "system_prompt",
    mono: true,
    rows: 6,
  },
  {
    id: "post_history_instructions",
    label: "Post-history Instructions",
    key: "post_history_instructions",
    mono: true,
    rows: 5,
  },
  {
    id: "creator_notes",
    label: "Creator Notes",
    key: "creator_notes",
    description: "Notes from the card author. Not part of the character's in-world prompt.",
  },
  { id: "creator", label: "Creator", key: "creator" },
  { id: "character_version", label: "Character Version", key: "character_version" },
  { id: "nickname", label: "Nickname", key: "nickname" },
];

const CORE_LIST_SECTIONS: ListSectionDef[] = [
  {
    id: "alternate_greetings",
    label: "Alternative Greetings",
    key: "alternate_greetings",
    itemLabel: "Greeting",
    addLabel: "Add greeting",
    emptyLabel: "No alternate greetings yet.",
  },
  {
    id: "group_only_greetings",
    label: "Group-only Greetings",
    key: "group_only_greetings",
    itemLabel: "Greeting",
    addLabel: "Add greeting",
    emptyLabel: "No group-only greetings yet.",
  },
  {
    id: "tags",
    label: "Tags",
    key: "tags",
    itemLabel: "Tag",
    addLabel: "Add tag",
    emptyLabel: "No tags yet.",
  },
];

function textSection(
  def: TextSectionDef,
  data: Record<string, unknown>,
  basePath: (string | number)[]
): CharacterTextSection {
  const section: CharacterTextSection = {
    id: def.id,
    label: def.label,
    kind: "text",
    value: readString(data[def.key]),
    path: [...basePath, def.key],
  };
  if (def.description) section.description = def.description;
  if (def.mono) section.mono = true;
  if (def.rows !== undefined) section.rows = def.rows;
  return section;
}

function listSection(
  def: ListSectionDef,
  data: Record<string, unknown>,
  basePath: (string | number)[]
): CharacterListSection {
  const section: CharacterListSection = {
    id: def.id,
    label: def.label,
    kind: "list",
    values: toStringArray(data[def.key]),
    path: [...basePath, def.key],
  };
  if (def.itemLabel) section.itemLabel = def.itemLabel;
  if (def.addLabel) section.addLabel = def.addLabel;
  if (def.emptyLabel) section.emptyLabel = def.emptyLabel;
  return section;
}

function parseLorebook(
  data: Record<string, unknown>,
  basePath: (string | number)[]
): CharacterLorebookSection {
  const bookRaw = data["character_book"];
  const book = isPlainObject(bookRaw) ? bookRaw : {};
  const bookName = typeof book.name === "string" ? book.name : "";
  const entriesRaw = Array.isArray(book.entries) ? book.entries : [];

  const entries: CharacterLoreEntry[] = entriesRaw.map((entryRaw, index) => {
    const entry = isPlainObject(entryRaw) ? entryRaw : {};

    let name = "";
    if (typeof entry.name === "string") name = entry.name;
    else if (typeof entry.comment === "string") name = entry.comment;

    const rawOrder = entry.insertion_order ?? entry.insertionOrder;

    return {
      index,
      name,
      keys: toStringArray(entry.keys),
      secondaryKeys: toStringArray(entry.secondary_keys),
      content: typeof entry.content === "string" ? entry.content : "",
      enabled: entry.enabled !== false,
      constant: entry.constant === true,
      insertionOrder: readNumber(rawOrder, 0),
      priority: readNumber(entry.priority, 0),
      comment: readString(entry.comment),
      selective: entry.selective === true,
      position: readPosition(entry.position),
      depth: readNullableNumber(entry.depth),
      probability: readNullableNumber(entry.probability),
      caseSensitive: entry.case_sensitive === true,
      useRegex: entry.use_regex === true,
      role: typeof entry.role === "string" ? entry.role : null,
      group: readString(entry.group),
      automationId: readString(entry.automation_id),
      excludeRecursion: entry.exclude_recursion === true,
      matchWholeWords: entry.match_whole_words === true,
      extensions: readExtensions(entry.extensions),
    };
  });

  return {
    id: "lorebooks",
    label: "Lorebooks",
    kind: "lorebook",
    bookName,
    entries,
    entriesPath: [...basePath, "character_book", "entries"],
    extensions: readExtensions(book.extensions),
  };
}

export function parseCharacterCard(raw: unknown): ParsedCharacterCard {
  const { data, basePath, spec, specVersion } = readEnvelope(raw);
  const name = readString(data.name, "Unnamed");
  const nickname = readString(data.nickname);

  const sections: CharacterSection[] = [];

  for (const def of CORE_TEXT_SECTIONS) {
    sections.push(textSection(def, data, basePath));
  }

  sections.push(listSection(CORE_LIST_SECTIONS[0], data, basePath));
  sections.push(listSection(CORE_LIST_SECTIONS[1], data, basePath));

  const mesExample = EXTRA_TEXT_SECTIONS.find((def) => def.id === "mes_example");
  if (mesExample) sections.push(textSection(mesExample, data, basePath));

  for (const def of EXTRA_TEXT_SECTIONS) {
    if (def.id === "mes_example") continue;
    sections.push(textSection(def, data, basePath));
  }

  sections.push(listSection(CORE_LIST_SECTIONS[2], data, basePath));
  sections.push(parseLorebook(data, basePath));

  return { spec, specVersion, name, nickname, sections, basePath };
}

export function createEmptyCharacterCard(
  name: string,
  specVersion: "2.0" | "3.0" = "2.0"
): Record<string, unknown> {
  const isV3 = String(specVersion).startsWith("3");
  const data: Record<string, unknown> = {
    name,
    nickname: "",
    description: "",
    personality: "",
    backstory: "",
    appearance: "",
    scenario: "",
    first_mes: "",
    mes_example: "",
    creator_notes: "",
    system_prompt: "",
    post_history_instructions: "",
    alternate_greetings: [],
    group_only_greetings: [],
    tags: [],
    creator: "",
    character_version: "",
    character_book: {
      name: "",
      entries: [],
      extensions: {},
    },
    extensions: {},
  };
  if (isV3) data.assets = [];

  return {
    spec: isV3 ? "chara_card_v3" : "chara_card_v2",
    spec_version: specVersion,
    data,
  };
}

// ── Editing ──────────────────────────────────────────────────────────────────

function clampIndex(index: number, length: number): number {
  if (!Number.isFinite(index)) return length;
  return Math.max(0, Math.min(Math.trunc(index), length));
}

export function applyCharacterEdits(
  raw: Record<string, unknown>,
  edits: CharacterEdit[]
): Record<string, unknown> {
  let result: Record<string, unknown> = structuredClone(raw);

  for (const edit of edits) {
    if (edit.op === "replace") {
      result = structuredClone(edit.card);
      continue;
    }

    if (edit.op === "set") {
      setAtPath(result, edit.path, edit.value);
      continue;
    }

    if (edit.op === "insert") {
      const target = getAtPath(result, edit.path);
      if (Array.isArray(target)) {
        target.splice(clampIndex(edit.index, target.length), 0, edit.value);
      } else if (target === undefined) {
        // The array does not exist yet (e.g. a legacy flat card gaining its
        // first lorebook entry): create it at the requested path.
        const created: unknown[] = [];
        created.splice(clampIndex(edit.index, created.length), 0, edit.value);
        setAtPath(result, edit.path, created);
      }
      continue;
    }

    if (edit.op === "remove") {
      const target = getAtPath(result, edit.path);
      if (Array.isArray(target)) {
        const index = Math.trunc(edit.index);
        if (index >= 0 && index < target.length) target.splice(index, 1);
      }
    }
  }

  return result;
}

// ── Analysis ─────────────────────────────────────────────────────────────────

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(0, Math.ceil(text.length / 4));
}

function tokensForChars(chars: number): number {
  return chars <= 0 ? 0 : Math.ceil(chars / 4);
}

export type CharacterIssue = {
  id: string;
  severity: "error" | "warning" | "info";
  sectionId?: string;
  entryIndex?: number;
  path?: (string | number)[];
  message: string;
  hint?: string;
};

export type CharacterHealth = {
  ok: boolean;
  score: number;
  errors: number;
  warnings: number;
  issues: CharacterIssue[];
  stats: {
    chars: number;
    approxTokens: number;
    sections: Array<{
      id: string;
      label: string;
      chars: number;
      approxTokens: number;
    }>;
    lorebookEntries: number;
    activeLorebookEntries: number;
    greetingCount: number;
  };
};

function sectionChars(section: CharacterSection): number {
  if (section.kind === "text") return section.value.length;
  if (section.kind === "list") {
    return section.values.reduce((total, value) => total + value.length, 0);
  }
  return section.entries.reduce(
    (total, entry) => total + entry.content.length,
    0
  );
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

function compileRegex(key: string): boolean {
  try {
    new RegExp(key);
    return true;
  } catch {
    return false;
  }
}

export function validateCharacterCard(raw: unknown): CharacterHealth {
  const { data, basePath, specVersion } = readEnvelope(raw);
  const parsed = parseCharacterCard(raw);
  const lorebook = parsed.sections.find(
    (section): section is CharacterLorebookSection =>
      section.kind === "lorebook"
  );
  const entries = lorebook?.entries ?? [];
  const entriesPath = lorebook?.entriesPath ?? [...basePath, "character_book", "entries"];
  const alternateGreetings = toStringArray(data.alternate_greetings);
  const groupGreetings = toStringArray(data.group_only_greetings);
  const tags = toStringArray(data.tags);
  const name = readString(data.name);

  const issues: CharacterIssue[] = [];

  // Errors
  if (!name.trim()) {
    issues.push({
      id: "name-empty",
      severity: "error",
      sectionId: "name",
      path: [...basePath, "name"],
      message: "Character name is empty.",
      hint: "Give the card a name so it can be identified.",
    });
  }
  if (!readString(data.description).trim()) {
    issues.push({
      id: "description-empty",
      severity: "error",
      sectionId: "description",
      path: [...basePath, "description"],
      message: "Description is empty.",
      hint: "Describe the character; this is the core of the card.",
    });
  }
  if (!readString(data.first_mes).trim()) {
    issues.push({
      id: "first-mes-empty",
      severity: "error",
      sectionId: "first_mes",
      path: [...basePath, "first_mes"],
      message: "First message is empty.",
      hint: "Add the opening message the character sends.",
    });
  }

  const entriesByName = new Map<string, number[]>();
  const keysById = new Map<string, { key: string; indices: number[] }>();

  for (const entry of entries) {
    const entryPath = [...entriesPath, entry.index];

    if (!entry.content.trim()) {
      issues.push({
        id: `lorebook-empty-content-${entry.index}`,
        severity: "error",
        sectionId: "lorebooks",
        entryIndex: entry.index,
        path: [...entryPath, "content"],
        message: `Lorebook entry ${entry.index + 1} has no content.`,
        hint: "Add the lore text or remove the entry.",
      });
    }

    const entryName = entry.name.trim();
    if (entryName) {
      const normalized = entryName.toLowerCase();
      const indices = entriesByName.get(normalized) ?? [];
      indices.push(entry.index);
      entriesByName.set(normalized, indices);
    }

    for (const key of entry.keys) {
      const normalized = normalizeKey(key);
      if (!normalized) continue;
      const group = keysById.get(normalized) ?? {
        key: key.trim(),
        indices: [],
      };
      if (!group.indices.includes(entry.index)) group.indices.push(entry.index);
      keysById.set(normalized, group);
    }

    // Warnings
    if (entry.enabled && !entry.constant && entry.keys.length === 0) {
      issues.push({
        id: `lorebook-missing-keys-${entry.index}`,
        severity: "warning",
        sectionId: "lorebooks",
        entryIndex: entry.index,
        path: [...entryPath, "keys"],
        message: `Lorebook entry ${entry.index + 1} has no primary keys and is not constant.`,
        hint: "Add primary keys so the entry can activate, or mark it constant.",
      });
    }
    if (entry.secondaryKeys.length > 0 && entry.keys.length === 0) {
      issues.push({
        id: `lorebook-secondary-without-primary-${entry.index}`,
        severity: "warning",
        sectionId: "lorebooks",
        entryIndex: entry.index,
        path: [...entryPath, "secondary_keys"],
        message: `Lorebook entry ${entry.index + 1} has secondary keys but no primary keys.`,
        hint: "Secondary keys are only checked after a primary key matches.",
      });
    }
    if (entry.useRegex) {
      const invalid = [...entry.keys, ...entry.secondaryKeys].filter(
        (key) => !compileRegex(key)
      );
      if (invalid.length > 0) {
        issues.push({
          id: `lorebook-invalid-regex-${entry.index}`,
          severity: "warning",
          sectionId: "lorebooks",
          entryIndex: entry.index,
          path: [...entryPath, "keys"],
          message: `Lorebook entry ${entry.index + 1} has an invalid regular expression.`,
          hint: "Fix the key pattern or turn off regex matching.",
        });
      }
    }

    if (entry.constant && !entry.enabled) {
      issues.push({
        id: `lorebook-disabled-constant-${entry.index}`,
        severity: "warning",
        sectionId: "lorebooks",
        entryIndex: entry.index,
        path: entryPath,
        message: `Lorebook entry ${entry.index + 1} is constant but disabled, so it will never activate.`,
        hint: "Enable the entry or turn off constant.",
      });
    }
    if (entry.constant) {
      issues.push({
        id: `lorebook-constant-${entry.index}`,
        severity: "info",
        sectionId: "lorebooks",
        entryIndex: entry.index,
        path: entryPath,
        message: `Lorebook entry ${entry.index + 1} is constant and always active.`,
      });
    }
  }

  for (const [normalized, indices] of entriesByName) {
    if (indices.length < 2) continue;
    const displayName = entries[indices[0]]?.name ?? normalized;
    issues.push({
      id: `lorebook-duplicate-name-${indices[0]}`,
      severity: "error",
      sectionId: "lorebooks",
      entryIndex: indices[1],
      path: [...entriesPath, indices[1], "name"],
      message: `Lorebook entry name "${displayName}" is used by ${indices.length} entries.`,
      hint: "Give each entry a unique name.",
    });
  }

  for (const group of keysById.values()) {
    if (group.indices.length < 2) continue;
    issues.push({
      id: `lorebook-duplicate-key-${group.indices[0]}`,
      severity: "warning",
      sectionId: "lorebooks",
      entryIndex: group.indices[1],
      path: [...entriesPath, group.indices[1], "keys"],
      message: `Primary key "${group.key}" is used by ${group.indices.length} lorebook entries.`,
      hint: "Duplicate keys can activate the same lore in several entries. Is this intentional?",
    });
  }

  for (const { key, label } of [
    { key: "personality", label: "Personality" },
    { key: "scenario", label: "Scenario" },
    { key: "mes_example", label: "Example Dialogue" },
  ]) {
    if (!readString(data[key]).trim()) {
      issues.push({
        id: `empty-${key}`,
        severity: "warning",
        sectionId: key,
        path: [...basePath, key],
        message: `${label} is empty.`,
        hint: "Add a little detail so the character has more to work with.",
      });
    }
  }

  if (name.length > 80) {
    issues.push({
      id: "name-too-long",
      severity: "warning",
      sectionId: "name",
      path: [...basePath, "name"],
      message: "Character name is longer than 80 characters.",
      hint: "Shorten the name so it fits in lists and prompts.",
    });
  }

  if (!specVersion.trim()) {
    issues.push({
      id: "spec-version-missing",
      severity: "warning",
      path: ["spec_version"],
      message: "spec_version is missing.",
      hint: 'Add `"spec_version": "2.0"` (or `"3.0"` for v3 cards).',
    });
  }

  const tagsSeen = new Map<string, string[]>();
  for (const tag of tags) {
    const normalized = normalizeKey(tag);
    if (!normalized) continue;
    const list = tagsSeen.get(normalized) ?? [];
    list.push(tag);
    tagsSeen.set(normalized, list);
  }
  for (const [normalized, list] of tagsSeen) {
    if (list.length < 2) continue;
    issues.push({
      id: `duplicate-tag-${normalized}`,
      severity: "warning",
      sectionId: "tags",
      message: `Tag "${list[0]}" appears ${list.length} times.`,
      hint: "Remove duplicate tags.",
    });
  }

  const sectionStats = parsed.sections.map((section) => {
    const chars = sectionChars(section);
    return {
      id: section.id,
      label: section.label,
      chars,
      approxTokens: tokensForChars(chars),
    };
  });
  const totalChars = sectionStats.reduce((total, section) => total + section.chars, 0);
  const approxTokens = tokensForChars(totalChars);

  if (entries.length === 0) {
    issues.push({
      id: "no-lorebook-entries",
      severity: "info",
      sectionId: "lorebooks",
      message: "No lorebook entries yet.",
      hint: "Lorebook entries add world facts that activate on keywords. Is this character meant to have any?",
    });
  }
  if (alternateGreetings.length === 0) {
    issues.push({
      id: "no-alternate-greetings",
      severity: "info",
      sectionId: "alternate_greetings",
      message: "No alternate greetings yet.",
      hint: "Alternate greetings let the user pick a different opening.",
    });
  }

  const errors = issues.filter((issue) => issue.severity === "error").length;
  const warnings = issues.filter((issue) => issue.severity === "warning").length;

  return {
    ok: errors === 0,
    score: Math.max(0, 100 - errors * 15 - warnings * 5),
    errors,
    warnings,
    issues,
    stats: {
      chars: totalChars,
      approxTokens,
      sections: sectionStats,
      lorebookEntries: entries.length,
      activeLorebookEntries: entries.filter((entry) => entry.enabled).length,
      greetingCount: alternateGreetings.length + groupGreetings.length,
    },
  };
}

// ── Diffing ──────────────────────────────────────────────────────────────────

export type CharacterChange = {
  sectionId: string;
  label: string;
  kind: "text" | "list" | "lorebook" | "meta";
  change: "added" | "removed" | "modified";
  beforePreview?: string;
  afterPreview?: string;
  added?: number;
  removed?: number;
  entryChanges?: Array<{
    index: number;
    name?: string;
    change: "added" | "removed" | "modified";
    fields?: string[];
  }>;
};

export type CharacterChangeReport = {
  summary: string;
  changes: CharacterChange[];
  health: CharacterHealth;
  charsBefore: number;
  charsAfter: number;
  approxTokensBefore: number;
  approxTokensAfter: number;
};

function preview(value: string): string {
  if (value.length <= 240) return value;
  return `${value.slice(0, 240)}…`;
}

function greetingSummary(count: number, label: string): string {
  return `${count} ${label}`;
}

function listDiff(before: string[], after: string[]): { added: number; removed: number } {
  const counts = new Map<string, number>();
  for (const value of before) counts.set(value, (counts.get(value) ?? 0) + 1);

  let added = 0;
  for (const value of after) {
    const remaining = counts.get(value) ?? 0;
    if (remaining > 0) counts.set(value, remaining - 1);
    else added += 1;
  }

  let removed = 0;
  for (const remaining of counts.values()) removed += remaining;
  return { added, removed };
}

const LORE_DIFF_FIELDS: Array<keyof CharacterLoreEntry> = [
  "name",
  "keys",
  "secondaryKeys",
  "content",
  "enabled",
  "constant",
  "insertionOrder",
  "priority",
  "comment",
  "selective",
  "position",
  "depth",
  "probability",
  "caseSensitive",
  "useRegex",
  "role",
  "group",
  "automationId",
  "excludeRecursion",
  "matchWholeWords",
  "extensions",
];

function loreFieldsChanged(
  before: CharacterLoreEntry,
  after: CharacterLoreEntry
): string[] {
  const fields: string[] = [];
  for (const field of LORE_DIFF_FIELDS) {
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
      fields.push(String(field));
    }
  }
  return fields;
}

export function diffCharacterCards(
  before: unknown,
  after: unknown
): CharacterChangeReport {
  const beforeCard = parseCharacterCard(before);
  const afterCard = parseCharacterCard(after);
  const beforeHealth = validateCharacterCard(before);
  const health = validateCharacterCard(after);

  const changes: CharacterChange[] = [];
  const summaryParts: string[] = [];

  // Meta first: name, spec, spec version.
  if (beforeCard.name !== afterCard.name) {
    changes.push({
      sectionId: "meta",
      label: "Name",
      kind: "meta",
      change: "modified",
      beforePreview: preview(beforeCard.name),
      afterPreview: preview(afterCard.name),
    });
    summaryParts.push(`Name changed to "${afterCard.name}"`);
  }
  if (beforeCard.spec !== afterCard.spec) {
    changes.push({
      sectionId: "meta",
      label: "Spec",
      kind: "meta",
      change: "modified",
      beforePreview: preview(beforeCard.spec),
      afterPreview: preview(afterCard.spec),
    });
    summaryParts.push(`Spec changed to ${afterCard.spec}`);
  }
  if (beforeCard.specVersion !== afterCard.specVersion) {
    changes.push({
      sectionId: "meta",
      label: "Spec Version",
      kind: "meta",
      change: "modified",
      beforePreview: preview(beforeCard.specVersion),
      afterPreview: preview(afterCard.specVersion),
    });
    summaryParts.push(
      beforeCard.specVersion
        ? `Spec version changed to ${afterCard.specVersion || "(none)"}`
        : `Spec version added (${afterCard.specVersion || "none"})`
    );
  }

  const beforeById = new Map(beforeCard.sections.map((section) => [section.id, section] as const));
  const seen = new Set<string>();

  for (const afterSection of afterCard.sections) {
    seen.add(afterSection.id);
    const beforeSection = beforeById.get(afterSection.id);
    if (!beforeSection) {
      // A section only exists after the change.
      changes.push({
        sectionId: afterSection.id,
        label: afterSection.label,
        kind: afterSection.kind,
        change: "added",
        afterPreview: preview(sectionText(afterSection)),
      });
      summaryParts.push(`${afterSection.label} added`);
      continue;
    }

    if (afterSection.kind === "text" && beforeSection.kind === "text") {
      if (afterSection.value === beforeSection.value) continue;
      const change =
        beforeSection.value.length === 0
          ? "added"
          : afterSection.value.length === 0
            ? "removed"
            : "modified";
      const delta = afterSection.value.length - beforeSection.value.length;
      const changeEntry: CharacterChange = {
        sectionId: afterSection.id,
        label: afterSection.label,
        kind: "text",
        change,
        beforePreview: preview(beforeSection.value),
        afterPreview: preview(afterSection.value),
      };
      changes.push(changeEntry);

      if (change === "added") {
        summaryParts.push(
          `${afterSection.label} added (+${afterSection.value.length} chars)`
        );
      } else if (change === "removed") {
        summaryParts.push(
          `${afterSection.label} cleared (-${beforeSection.value.length} chars)`
        );
      } else {
        const sign = delta >= 0 ? "+" : "";
        summaryParts.push(`${afterSection.label} updated (${sign}${delta} chars)`);
      }
      continue;
    }

    if (afterSection.kind === "list" && beforeSection.kind === "list") {
      if (JSON.stringify(afterSection.values) === JSON.stringify(beforeSection.values)) {
        continue;
      }
      const { added, removed } = listDiff(
        beforeSection.values,
        afterSection.values
      );
      const change =
        added > 0 && removed === 0
          ? "added"
          : removed > 0 && added === 0
            ? "removed"
            : "modified";
      changes.push({
        sectionId: afterSection.id,
        label: afterSection.label,
        kind: "list",
        change,
        beforePreview: beforeSection.values.length
          ? preview(beforeSection.values.join("\n"))
          : undefined,
        afterPreview: afterSection.values.length
          ? preview(afterSection.values.join("\n"))
          : undefined,
        added,
        removed,
      });

      if (added > 0 && removed === 0) {
        summaryParts.push(`${afterSection.label}: ${greetingSummary(added, "added")}`);
      } else if (removed > 0 && added === 0) {
        summaryParts.push(`${afterSection.label}: ${greetingSummary(removed, "removed")}`);
      } else {
        summaryParts.push(
          `${afterSection.label} updated (+${added}/-${removed})`
        );
      }
      continue;
    }

    if (afterSection.kind === "lorebook" && beforeSection.kind === "lorebook") {
      const entryChanges: NonNullable<CharacterChange["entryChanges"]> = [];
      let added = 0;
      let removed = 0;
      let modified = 0;

      // Pair after-entries with before-entries. Same index + same name wins;
      // then a name match (handles removals shifting indices); then the same
      // index as a last resort (treat it as an in-place edit).
      const matchedBefore = new Set<number>();
      const beforeForAfter = new Map<number, CharacterLoreEntry>();

      const namesEqual = (a: CharacterLoreEntry, b: CharacterLoreEntry) => {
        const left = a.name.trim().toLowerCase();
        const right = b.name.trim().toLowerCase();
        return left === right;
      };

      for (const afterEntry of afterSection.entries) {
        const beforeEntry = beforeSection.entries[afterEntry.index];
        if (
          beforeEntry &&
          !matchedBefore.has(beforeEntry.index) &&
          namesEqual(beforeEntry, afterEntry)
        ) {
          beforeForAfter.set(afterEntry.index, beforeEntry);
          matchedBefore.add(beforeEntry.index);
        }
      }

      for (const afterEntry of afterSection.entries) {
        if (beforeForAfter.has(afterEntry.index)) continue;

        let beforeEntry: CharacterLoreEntry | undefined;
        const afterName = afterEntry.name.trim().toLowerCase();
        if (afterName) {
          beforeEntry = beforeSection.entries.find(
            (candidate) =>
              !matchedBefore.has(candidate.index) &&
              candidate.name.trim().toLowerCase() === afterName
          );
        }
        if (!beforeEntry) {
          const byIndex = beforeSection.entries[afterEntry.index];
          if (byIndex && !matchedBefore.has(byIndex.index)) beforeEntry = byIndex;
        }

        if (beforeEntry) {
          beforeForAfter.set(afterEntry.index, beforeEntry);
          matchedBefore.add(beforeEntry.index);
        }
      }

      for (const afterEntry of afterSection.entries) {
        const beforeEntry = beforeForAfter.get(afterEntry.index);
        if (!beforeEntry) {
          entryChanges.push({
            index: afterEntry.index,
            name: afterEntry.name || undefined,
            change: "added",
          });
          added += 1;
          continue;
        }

        const fields = loreFieldsChanged(beforeEntry, afterEntry);
        if (fields.length > 0) {
          entryChanges.push({
            index: afterEntry.index,
            name: afterEntry.name || beforeEntry.name || undefined,
            change: "modified",
            fields,
          });
          modified += 1;
        }
      }

      for (const beforeEntry of beforeSection.entries) {
        if (matchedBefore.has(beforeEntry.index)) continue;
        entryChanges.push({
          index: beforeEntry.index,
          name: beforeEntry.name || undefined,
          change: "removed",
        });
        removed += 1;
      }

      if (entryChanges.length === 0) continue;

      const change =
        modified === 0 && removed === 0
          ? "added"
          : modified === 0 && added === 0
            ? "removed"
            : "modified";
      const beforeNames = beforeSection.entries
        .map((entry) => entry.name || `Entry ${entry.index + 1}`)
        .join(", ");
      const afterNames = afterSection.entries
        .map((entry) => entry.name || `Entry ${entry.index + 1}`)
        .join(", ");

      changes.push({
        sectionId: afterSection.id,
        label: afterSection.label,
        kind: "lorebook",
        change,
        beforePreview: beforeNames ? preview(beforeNames) : undefined,
        afterPreview: afterNames ? preview(afterNames) : undefined,
        added,
        removed,
        entryChanges,
      });

      const parts: string[] = [];
      if (added > 0) {
        parts.push(`${added} ${added === 1 ? "entry" : "entries"} added`);
      }
      if (removed > 0) {
        parts.push(`${removed} ${removed === 1 ? "entry" : "entries"} removed`);
      }
      if (modified > 0) {
        parts.push(`${modified} ${modified === 1 ? "entry" : "entries"} updated`);
      }
      summaryParts.push(`${afterSection.label}: ${parts.join(", ")}`);
      continue;
    }
  }

  for (const beforeSection of beforeCard.sections) {
    if (seen.has(beforeSection.id)) continue;
    changes.push({
      sectionId: beforeSection.id,
      label: beforeSection.label,
      kind: beforeSection.kind,
      change: "removed",
      beforePreview: preview(sectionText(beforeSection)),
    });
    summaryParts.push(`${beforeSection.label} removed`);
  }

  return {
    summary: summaryParts.length > 0 ? summaryParts.join("; ") : "No changes.",
    changes,
    health,
    charsBefore: beforeHealth.stats.chars,
    charsAfter: health.stats.chars,
    approxTokensBefore: beforeHealth.stats.approxTokens,
    approxTokensAfter: health.stats.approxTokens,
  };
}

function sectionText(section: CharacterSection): string {
  if (section.kind === "text") return section.value;
  if (section.kind === "list") return section.values.join("\n");
  return section.entries
    .map((entry) => entry.name || entry.content)
    .join("\n");
}

// ── Prompt section ───────────────────────────────────────────────────────────

function stripDataUris(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDataUris);
  if (!isPlainObject(value)) return value;

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (
      key === "uri" &&
      typeof entry === "string" &&
      entry.startsWith("data:")
    ) {
      out[key] = "[omitted: embedded data URI]";
      continue;
    }
    out[key] = stripDataUris(entry);
  }
  return out;
}

function compactForDisplay(source: unknown): unknown {
  if (!isPlainObject(source)) return stripDataUris(source);

  const clone = structuredClone(source);
  if (isPlainObject(clone.data)) {
    delete clone.data.assets;
  } else {
    delete clone.assets;
  }
  return stripDataUris(clone);
}

export function buildCharacterPromptSection(input: {
  path: string;
  text: string;
  raw: Record<string, unknown>;
  health?: CharacterHealth;
}): string {
  const parsed = parseCharacterCard(input.raw);
  const health = input.health ?? validateCharacterCard(input.raw);
  const sourceChars =
    input.text.length > 0
      ? input.text.length
      : JSON.stringify(input.raw ?? {}).length;
  const approxTokens = tokensForChars(sourceChars);

  let jsonText: string;
  let parsedText: unknown;
  let textIsJson = false;
  try {
    parsedText = JSON.parse(input.text);
    textIsJson = true;
  } catch {
    textIsJson = false;
  }

  if (textIsJson) {
    jsonText = JSON.stringify(compactForDisplay(parsedText), null, 2);
  } else if (input.text.trim().length === 0) {
    jsonText = JSON.stringify(compactForDisplay(input.raw), null, 2);
  } else {
    jsonText = input.text;
  }

  let truncated = false;
  const MAX_JSON_CHARS = 60_000;
  if (jsonText.length > MAX_JSON_CHARS) {
    jsonText = jsonText.slice(0, MAX_JSON_CHARS);
    truncated = true;
  }

  const lines: string[] = [
    "## Active Character Card (already loaded — do NOT call file_read just to see it)",
    "",
    `Path: \`${input.path}\``,
    `Spec: ${parsed.spec}${parsed.specVersion ? ` (${parsed.specVersion})` : ""}`,
    `Size: ${sourceChars} chars (~${approxTokens} tokens)`,
    `Health: ${health.ok ? "OK" : "needs attention"} — ${health.errors} error(s), ${health.warnings} warning(s)`,
    "",
    "```json",
    jsonText,
    "```",
  ];

  if (truncated) {
    lines.push(
      "",
      `> Output was truncated at ${MAX_JSON_CHARS.toLocaleString("en-US")} characters. Use \`file_read\` on \`${input.path}\` for the full card.`
    );
  }

  lines.push(
    "",
    "Notes:",
    "- Preserve unknown fields and extensions when editing this card.",
    "- This snapshot is refreshed for every message; treat it as the current card.",
    "- Re-read only if an edit fails or you suspect a concurrent change during this run."
  );

  return lines.join("\n");
}
