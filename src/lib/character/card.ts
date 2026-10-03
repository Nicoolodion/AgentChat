export type CharacterTextSection = {
  id: string;
  label: string;
  kind: "text";
  value: string;
  path: (string | number)[];
};

export type CharacterListSection = {
  id: string;
  label: string;
  kind: "list";
  values: string[];
  path: (string | number)[];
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
};

export type CharacterLorebookSection = {
  id: "lorebooks";
  label: string;
  kind: "lorebook";
  bookName: string;
  entries: CharacterLoreEntry[];
};

export type CharacterSection =
  | CharacterTextSection
  | CharacterListSection
  | CharacterLorebookSection;

export type ParsedCharacterCard = {
  spec: string;
  name: string;
  sections: CharacterSection[];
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

export function getAtPath(obj: unknown, path: (string | number)[]): unknown {
  let current: unknown = obj;
  for (const key of path) {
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
      let next = current[prop];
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
  if (Array.isArray(current)) {
    const index = toIndex(lastKey);
    if (index === null) return;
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

const TEXT_SECTIONS: Array<{ id: string; label: string; key: string }> = [
  { id: "description", label: "Description", key: "description" },
  { id: "personality", label: "Personality", key: "personality" },
  { id: "backstory", label: "Backstory", key: "backstory" },
  { id: "appearance", label: "Appearance", key: "appearance" },
  { id: "scenario", label: "Scenario", key: "scenario" },
  { id: "first_mes", label: "First Message", key: "first_mes" },
];

function parseLorebook(data: Record<string, unknown>): CharacterLorebookSection {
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
    };
  });

  return {
    id: "lorebooks",
    label: "Lorebooks",
    kind: "lorebook",
    bookName,
    entries,
  };
}

export function parseCharacterCard(raw: unknown): ParsedCharacterCard {
  let data: Record<string, unknown> = {};
  let spec = "chara_card_v2";

  if (isPlainObject(raw)) {
    if (isPlainObject(raw.data)) {
      data = raw.data;
      if (typeof raw.spec === "string") spec = raw.spec;
    } else {
      data = raw;
    }
  }

  const name = typeof data.name === "string" ? data.name : "Unnamed";

  const sections: CharacterSection[] = [];
  for (const def of TEXT_SECTIONS) {
    const rawValue = data[def.key];
    sections.push({
      id: def.id,
      label: def.label,
      kind: "text",
      value: typeof rawValue === "string" ? rawValue : "",
      path: ["data", def.key],
    });
  }

  const greetingsRaw = data["alternate_greetings"];
  sections.push({
    id: "alternate_greetings",
    label: "Alternative Greetings",
    kind: "list",
    values: toStringArray(greetingsRaw),
    path: ["data", "alternate_greetings"],
  });

  const exampleRaw = data["mes_example"];
  sections.push({
    id: "mes_example",
    label: "Example Dialogue",
    kind: "text",
    value: typeof exampleRaw === "string" ? exampleRaw : "",
    path: ["data", "mes_example"],
  });

  sections.push(parseLorebook(data));

  return { spec, name, sections };
}

export function createEmptyCharacterCard(name: string): Record<string, unknown> {
  return {
    spec: "chara_card_v2",
    spec_version: "2.0",
    data: {
      name,
      description: "",
      personality: "",
      backstory: "",
      appearance: "",
      scenario: "",
      first_mes: "",
      mes_example: "",
      alternate_greetings: [],
      character_book: {
        name: "",
        entries: [],
      },
    },
  };
}

// ── Edits ────────────────────────────────────────────────────────────────────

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
