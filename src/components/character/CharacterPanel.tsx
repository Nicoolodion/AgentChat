"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  BookOpen,
  ChevronRight,
  FilePlus2,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  Type,
  X,
} from "lucide-react";

import type {
  CharacterEdit,
  CharacterLorebookSection,
  CharacterSection,
} from "@/lib/character/card";
import { cn } from "@/lib/ui";

type CharacterFile = { path: string; name: string; size: number; modifiedAt: string };

type SelectedCard = {
  name: string;
  sections: CharacterSection[];
};

const ENTRIES_PATH = ["data", "character_book", "entries"];

function sectionIcon(section: CharacterSection) {
  if (section.kind === "lorebook") return BookOpen;
  if (section.kind === "list") return Plus;
  return Type;
}

function sectionSummary(section: CharacterSection): string {
  if (section.kind === "lorebook") {
    return `${section.entries.length} entr${section.entries.length === 1 ? "y" : "ies"}`;
  }
  if (section.kind === "list") {
    return `${section.values.length} greeting${section.values.length === 1 ? "" : "s"}`;
  }
  const text = section.value.trim().replace(/\s+/g, " ");
  return text.length > 80 ? `${text.slice(0, 80)}…` : text || "empty";
}

/**
 * Bottom-right panel for a Character chat: lists the JSON character sheets in
 * the workspace output/ directory and their sections. The selected sheet is
 * parsed server-side (Chara Card v2); clicking a section opens the editor
 * overlay. `refreshKey` is bumped by the parent when the agent writes files so
 * the list + values re-read automatically.
 */
export function CharacterPanel({
  sessionId,
  refreshKey,
  onEditSection,
}: {
  sessionId: string;
  refreshKey: number;
  onEditSection: (filePath: string, section: CharacterSection) => void;
}) {
  const [files, setFiles] = useState<CharacterFile[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [card, setCard] = useState<SelectedCard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const selectedRef = useRef<string | null>(null);

  useEffect(() => {
    selectedRef.current = selectedPath;
  }, [selectedPath]);

  const load = useCallback(
    async (preferred?: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const listRes = await fetch(`/api/agent/sessions/${sessionId}/character`);
        const listData = (await listRes.json().catch(() => ({}))) as { files?: CharacterFile[] };
        const fileList = Array.isArray(listData.files) ? listData.files : [];
        setFiles(fileList);

        const target =
          preferred && fileList.some((f) => f.path === preferred)
            ? preferred
            : fileList[0]?.path ?? null;

        if (!target) {
          setSelectedPath(null);
          setCard(null);
          return;
        }

        const res = await fetch(
          `/api/agent/sessions/${sessionId}/character?path=${encodeURIComponent(target)}`,
        );
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          selected?: { path: string; card: SelectedCard } | null;
        };
        setSelectedPath(target);
        if (!res.ok || !data.selected) {
          setError(data.error ?? "Failed to load character sheet.");
          setCard(null);
          return;
        }
        setCard(data.selected.card);
      } catch {
        setError("Failed to load character sheets.");
      } finally {
        setLoading(false);
      }
    },
    [sessionId],
  );

  useEffect(() => {
    void load(selectedRef.current);
  }, [load, refreshKey]);

  async function createSheet() {
    const name = newName.trim() || "New Character";
    setCreating(true);
    setError(null);
    try {
      const res = await fetch(`/api/agent/sessions/${sessionId}/character`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
        body: JSON.stringify({ name }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        selected?: { path: string };
      };
      if (!res.ok) throw new Error(data.error ?? "Failed to create character sheet.");
      setNewName("");
      await load(data.selected?.path ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create character sheet.");
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1.5 border-b border-line px-3 py-2">
        <BookOpen className="mt-px h-3.5 w-3.5 text-agent" />
        <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-agent">
          Sections
        </span>
        <button
          onClick={() => void load(selectedRef.current)}
          className="ml-auto rounded-sm p-1 text-slate-500 transition hover:bg-surface-soft hover:text-white"
          title="Refresh sections"
          disabled={loading}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
        </button>
        <button
          onClick={() => setCreating((v) => !v)}
          className="rounded-sm p-1 text-slate-500 transition hover:bg-surface-soft hover:text-white"
          title="New character sheet"
        >
          <FilePlus2 className="h-3.5 w-3.5" />
        </button>
      </div>

      {creating && (
        <div className="flex items-center gap-1.5 border-b border-line bg-surface-soft/50 px-2 py-2">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void createSheet();
            }}
            placeholder="Character name"
            className="min-w-0 flex-1 border border-line bg-background px-2 py-1 text-xs text-white outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1"
          />
          <button
            onClick={() => void createSheet()}
            disabled={creating}
            className="inline-flex items-center gap-1 border border-agent bg-agent px-2 py-1 font-mono text-[10px] font-semibold text-[#17102b] disabled:opacity-50"
          >
            {creating ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plus className="h-3 w-3" />}
            Create
          </button>
        </div>
      )}

      {files.length > 1 && (
        <div className="border-b border-line px-2 py-1.5">
          <select
            value={selectedPath ?? ""}
            onChange={(e) => void load(e.target.value)}
            className="w-full cursor-pointer border border-line bg-background px-2 py-1 font-mono text-[11px] text-slate-200 outline-none"
          >
            {files.map((f) => (
              <option key={f.path} value={f.path}>
                {f.name}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {loading && !card && (
          <div className="flex h-full items-center justify-center text-slate-600">
            <Loader2 className="h-4 w-4 animate-spin" />
          </div>
        )}

        {!loading && files.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-3 text-center text-slate-600">
            <BookOpen className="h-6 w-6" />
            <p className="font-mono text-xs">no character sheet yet</p>
            <p className="font-mono text-[10px]">
              Create one, or ask the agent to build a character (it writes JSON into output/).
            </p>
          </div>
        )}

        {card && (
          <>
            <div className="mb-1.5 truncate px-1 text-sm font-medium text-white">{card.name}</div>
            <div className="space-y-0.5">
              {card.sections.map((section) => {
                const Icon = sectionIcon(section);
                return (
                  <button
                    key={section.id}
                    onClick={() => selectedPath && onEditSection(selectedPath, section)}
                    className="group flex w-full items-start gap-2 border border-transparent px-2 py-1.5 text-left transition hover:border-line hover:bg-surface-soft"
                  >
                    <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-agent" />
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-medium text-slate-100">{section.label}</div>
                      <div className="truncate font-mono text-[10px] text-slate-500">
                        {sectionSummary(section)}
                      </div>
                    </div>
                    <Pencil className="mt-0.5 h-3 w-3 shrink-0 text-slate-600 opacity-0 transition group-hover:opacity-100" />
                  </button>
                );
              })}
            </div>
          </>
        )}

        {error && (
          <div className="mt-2 border border-danger/40 bg-danger/10 px-2 py-1.5 font-mono text-[10px] text-danger">
            {error}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Overlay editor for one parsed section. Rendered above the chat when a section
 * is selected in the bottom-right panel. Saves via targeted Chara Card edits so
 * unknown fields (e.g. per-lorebook-entry extensions) are preserved, and so a
 * concurrent agent edit is not clobbered wholesale.
 */
export function SectionEditorOverlay({
  sessionId,
  filePath,
  section,
  onClose,
  onSaved,
}: {
  sessionId: string;
  filePath: string;
  section: CharacterSection;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [text, setText] = useState(section.kind === "text" ? section.value : "");
  const [values, setValues] = useState<string[]>(
    section.kind === "list" ? section.values : [],
  );
  const [entries, setEntries] = useState<LoreEntryDraft[]>(() =>
    section.kind === "lorebook" ? section.entries.map(toDraft) : [],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const put = useCallback(
    async (edits: CharacterEdit[]) => {
      const res = await fetch(`/api/agent/sessions/${sessionId}/character`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
        body: JSON.stringify({ path: filePath, edits }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? "Failed to save.");
    },
    [sessionId, filePath],
  );

  async function save() {
    setSaving(true);
    setError(null);
    try {
      if (section.kind === "text") {
        await put([{ op: "set", path: section.path, value: text }]);
      } else if (section.kind === "list") {
        await put([{ op: "set", path: section.path, value: values.map((v) => v) }]);
      } else {
        const edits = buildLorebookEdits(section, entries);
        if (edits.length > 0) await put(edits);
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="animate-overlay-in absolute inset-0 z-50 flex items-center justify-center bg-background/85 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={section.label}
        className="animate-drawer-in flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden border border-line-strong bg-surface"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-white">{section.label}</div>
            <div className="truncate font-mono text-[10px] text-slate-500">{filePath}</div>
          </div>
          <button
            onClick={onClose}
            className="border border-line bg-surface-soft p-1.5 text-slate-400 transition hover:text-white"
            aria-label="Close editor"
          >
            <X className="mt-px h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {section.kind === "text" && (
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={20}
              className="w-full resize-y border border-line bg-background px-2.5 py-2 font-mono text-xs leading-relaxed text-slate-200 outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1"
            />
          )}

          {section.kind === "list" && (
            <ListEditor values={values} onChange={setValues} />
          )}

          {section.kind === "lorebook" && (
            <LorebookEditor entries={entries} onChange={setEntries} />
          )}

          {error && (
            <div className="mt-3 border border-danger/40 bg-danger/10 px-3 py-2 font-mono text-xs text-danger">
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-2.5">
          <button
            onClick={onClose}
            disabled={saving}
            className="border border-line bg-surface-soft px-3 py-1.5 font-mono text-[11px] text-slate-400 hover:border-line-strong hover:text-white"
          >
            Cancel
          </button>
          <button
            onClick={() => void save()}
            disabled={saving}
            className="inline-flex items-center gap-1.5 border border-agent bg-agent px-3 py-1.5 font-mono text-[11px] font-semibold text-[#17102b] transition hover:bg-agent/90 disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
            Save
          </button>
        </div>
      </div>
    </div>
  );
}

function ListEditor({
  values,
  onChange,
}: {
  values: string[];
  onChange: (values: string[]) => void;
}) {
  return (
    <div className="space-y-2">
      {values.map((value, index) => (
        <div key={index} className="flex items-start gap-2">
          <textarea
            value={value}
            onChange={(e) => {
              const next = [...values];
              next[index] = e.target.value;
              onChange(next);
            }}
            rows={4}
            className="min-w-0 flex-1 resize-y border border-line bg-background px-2.5 py-2 font-mono text-xs leading-relaxed text-slate-200 outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1"
          />
          <button
            onClick={() => onChange(values.filter((_, i) => i !== index))}
            className="mt-1 rounded-sm p-1 text-danger/70 transition hover:text-danger"
            title="Remove"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
      <button
        onClick={() => onChange([...values, ""])}
        className="inline-flex items-center gap-1.5 border border-line bg-surface-soft px-2.5 py-1.5 font-mono text-[11px] text-slate-300 transition hover:border-line-strong hover:text-white"
      >
        <Plus className="mt-px h-3 w-3" /> Add greeting
      </button>
    </div>
  );
}

type LoreEntryDraft = {
  key: string;
  originalIndex: number | null;
  removed: boolean;
  name: string;
  keysText: string;
  secondaryText: string;
  content: string;
  enabled: boolean;
  constant: boolean;
  insertionOrder: number;
  priority: number;
};

function toDraft(entry: CharacterLorebookSection["entries"][number]): LoreEntryDraft {
  return {
    key: `entry-${entry.index}`,
    originalIndex: entry.index,
    removed: false,
    name: entry.name,
    keysText: entry.keys.join(", "),
    secondaryText: entry.secondaryKeys.join(", "),
    content: entry.content,
    enabled: entry.enabled,
    constant: entry.constant,
    insertionOrder: entry.insertionOrder,
    priority: entry.priority,
  };
}

function splitKeys(text: string): string[] {
  return text
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function entryToObject(draft: LoreEntryDraft): Record<string, unknown> {
  return {
    name: draft.name,
    keys: splitKeys(draft.keysText),
    secondary_keys: splitKeys(draft.secondaryText),
    content: draft.content,
    enabled: draft.enabled,
    constant: draft.constant,
    insertion_order: draft.insertionOrder,
    priority: draft.priority,
  };
}

function buildLorebookEdits(
  section: CharacterLorebookSection,
  drafts: LoreEntryDraft[],
): CharacterEdit[] {
  const edits: CharacterEdit[] = [];
  const originalByIndex = new Map(section.entries.map((e) => [e.index, e] as const));

  // 1. Field edits on surviving original entries (use original indices so
  //    removals later don't shift them).
  for (const draft of drafts) {
    if (draft.originalIndex === null) continue;
    const original = originalByIndex.get(draft.originalIndex);
    if (!original) continue;
    const fields: Array<[keyof LoreEntryDraft, string]> = [
      ["name", "name"],
      ["keysText", "keys"],
      ["secondaryText", "secondary_keys"],
      ["content", "content"],
      ["enabled", "enabled"],
      ["constant", "constant"],
      ["insertionOrder", "insertion_order"],
      ["priority", "priority"],
    ];
    for (const [draftKey, jsonKey] of fields) {
      const nextValue =
        draftKey === "keysText"
          ? splitKeys(draft.keysText)
          : draftKey === "secondaryText"
            ? splitKeys(draft.secondaryText)
            : draft[draftKey];
      const prevValue =
        draftKey === "keysText"
          ? original.keys
          : draftKey === "secondaryText"
            ? original.secondaryKeys
            : (original as unknown as Record<string, unknown>)[draftKey];
      if (JSON.stringify(nextValue) !== JSON.stringify(prevValue)) {
        edits.push({
          op: "set",
          path: [...ENTRIES_PATH, draft.originalIndex, jsonKey],
          value: nextValue,
        });
      }
    }
  }

  // 2. Removals (descending index so earlier removals don't shift them).
  const removedIndices = drafts
    .filter((d) => d.removed && d.originalIndex !== null)
    .map((d) => d.originalIndex as number)
    .sort((a, b) => b - a);
  for (const index of removedIndices) {
    edits.push({ op: "remove", path: ENTRIES_PATH, index });
  }

  // 3. New entries appended at the end.
  for (const draft of drafts) {
    if (draft.originalIndex !== null || draft.removed) continue;
    edits.push({
      op: "insert",
      path: ENTRIES_PATH,
      index: Number.MAX_SAFE_INTEGER,
      value: entryToObject(draft),
    });
  }

  return edits;
}

// `removed` is carried on the draft but hidden from the editor UI.

function LorebookEditor({
  entries,
  onChange,
}: {
  entries: LoreEntryDraft[];
  onChange: (entries: LoreEntryDraft[]) => void;
}) {
  const [openKey, setOpenKey] = useState<string | null>(entries[0]?.key ?? null);

  function update(key: string, patch: Partial<LoreEntryDraft>) {
    onChange(entries.map((e) => (e.key === key ? { ...e, ...patch } : e)));
  }

  function remove(key: string) {
    onChange(entries.map((e) => (e.key === key ? { ...e, removed: true } : e)));
  }

  function add() {
    const key = `new-${Date.now()}`;
    onChange([
      ...entries,
      {
        key,
        originalIndex: null,
        removed: false,
        name: "",
        keysText: "",
        secondaryText: "",
        content: "",
        enabled: true,
        constant: false,
        insertionOrder: 0,
        priority: 0,
      },
    ]);
    setOpenKey(key);
  }

  const visible = entries.filter((e) => !e.removed);

  return (
    <div className="space-y-2">
      {visible.map((entry) => {
        const open = openKey === entry.key;
        return (
          <div key={entry.key} className="border border-line bg-background">
            <div className="flex items-center gap-2 px-2.5 py-2">
              <button
                onClick={() => setOpenKey(open ? null : entry.key)}
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
              >
                <ChevronRight
                  className={cn("h-3.5 w-3.5 shrink-0 text-slate-500 transition", open && "rotate-90")}
                />
                <span className="truncate text-xs font-medium text-slate-100">
                  {entry.name || "(unnamed entry)"}
                </span>
                {entry.constant && (
                  <span className="shrink-0 border border-agent/40 px-1 font-mono text-[9px] text-agent">
                    constant
                  </span>
                )}
              </button>
              <button
                onClick={() => remove(entry.key)}
                className="rounded-sm p-1 text-danger/70 transition hover:text-danger"
                title="Remove entry"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
            {open && (
              <div className="space-y-2 border-t border-line px-2.5 py-2.5">
                <Field label="Name">
                  <input
                    value={entry.name}
                    onChange={(e) => update(entry.key, { name: e.target.value })}
                    className="w-full border border-line bg-surface px-2 py-1 text-xs text-white outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1"
                  />
                </Field>
                <Field label="Primary keys (comma-separated)">
                  <input
                    value={entry.keysText}
                    onChange={(e) => update(entry.key, { keysText: e.target.value })}
                    className="w-full border border-line bg-surface px-2 py-1 font-mono text-xs text-white outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1"
                  />
                </Field>
                <Field label="Secondary keys (comma-separated)">
                  <input
                    value={entry.secondaryText}
                    onChange={(e) => update(entry.key, { secondaryText: e.target.value })}
                    className="w-full border border-line bg-surface px-2 py-1 font-mono text-xs text-white outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1"
                  />
                </Field>
                <Field label="Content">
                  <textarea
                    value={entry.content}
                    onChange={(e) => update(entry.key, { content: e.target.value })}
                    rows={5}
                    className="w-full resize-y border border-line bg-surface px-2 py-1 font-mono text-xs leading-relaxed text-slate-200 outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1"
                  />
                </Field>
                <div className="flex flex-wrap items-center gap-4">
                  <label className="flex items-center gap-1.5 font-mono text-[11px] text-slate-400">
                    <input
                      type="checkbox"
                      checked={entry.enabled}
                      onChange={(e) => update(entry.key, { enabled: e.target.checked })}
                    />
                    enabled
                  </label>
                  <label className="flex items-center gap-1.5 font-mono text-[11px] text-slate-400">
                    <input
                      type="checkbox"
                      checked={entry.constant}
                      onChange={(e) => update(entry.key, { constant: e.target.checked })}
                    />
                    constant
                  </label>
                  <label className="flex items-center gap-1.5 font-mono text-[11px] text-slate-400">
                    order
                    <input
                      type="number"
                      value={entry.insertionOrder}
                      onChange={(e) => update(entry.key, { insertionOrder: Number(e.target.value) || 0 })}
                      className="w-16 border border-line bg-surface px-1.5 py-0.5 text-xs text-white outline-none"
                    />
                  </label>
                  <label className="flex items-center gap-1.5 font-mono text-[11px] text-slate-400">
                    priority
                    <input
                      type="number"
                      value={entry.priority}
                      onChange={(e) => update(entry.key, { priority: Number(e.target.value) || 0 })}
                      className="w-16 border border-line bg-surface px-1.5 py-0.5 text-xs text-white outline-none"
                    />
                  </label>
                </div>
              </div>
            )}
          </div>
        );
      })}
      <button
        onClick={add}
        className="inline-flex items-center gap-1.5 border border-line bg-surface-soft px-2.5 py-1.5 font-mono text-[11px] text-slate-300 transition hover:border-line-strong hover:text-white"
      >
        <Plus className="mt-px h-3 w-3" /> Add lorebook entry
      </button>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block font-mono text-[10px] uppercase tracking-wide text-slate-500">
        {label}
      </span>
      {children}
    </label>
  );
}
