"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertTriangle,
  BookOpen,
  Braces,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Download,
  FilePlus2,
  FileX,
  Info,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  Type,
  Upload,
  X,
} from "lucide-react";

import {
  estimateTokens,
  type CharacterChangeReport,
  type CharacterHealth,
  type CharacterIssue,
  type CharacterLorebookSection,
  type CharacterSection,
  type CharacterEdit,
} from "@/lib/character/card";
import type { CharacterSheet, CharacterSheetState } from "@/lib/character/use-character-sheet";
import { useFocusTrap } from "@/components/admin/admin-ui";
import { CharacterContextModal } from "@/components/character/CharacterContextModal";
import { cn } from "@/lib/ui";

/**
 * The hook is being extended in parallel (health, invalidFiles, sessionId).
 * Treat those fields as optional while typing so this UI compiles against both
 * the current and the extended state without adding a second state source.
 */
export type CharacterPanelFile = {
  path: string;
  name: string;
  size?: number;
  modifiedAt?: string;
  error?: string;
  parseError?: string;
  reason?: string;
};

export type CharacterPanelSheetState = CharacterSheetState & {
  health?: CharacterHealth | null;
  invalidFiles?: CharacterPanelFile[];
  sessionId?: string | null;
};

const ICON_BUTTON_CLASS =
  "rounded-sm p-1 text-slate-500 transition hover:bg-surface-soft hover:text-white disabled:opacity-40";

const INPUT_CLASS =
  "w-full border border-line bg-surface px-2 py-1 text-xs text-white outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1";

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
    const item = (section.itemLabel ?? "item").toLowerCase();
    return `${section.values.length} ${section.values.length === 1 ? item : `${item}s`}`;
  }
  const text = section.value.trim().replace(/\s+/g, " ");
  return text.length > 60 ? `${text.slice(0, 60)}…` : text || "empty";
}

function sectionText(section: CharacterSection): string {
  if (section.kind === "text") return section.value;
  if (section.kind === "list") return section.values.join("\n");
  return section.entries.map((entry) => entry.content || entry.name).join("\n");
}

function sectionTokens(section: CharacterSection, health: CharacterHealth | null): number {
  const stat = health?.stats.sections.find((item) => item.id === section.id);
  if (stat) return stat.approxTokens;
  return estimateTokens(sectionText(section));
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function parseErrorFor(file: CharacterPanelFile): string {
  return (
    file.error ??
    file.parseError ??
    file.reason ??
    "Could not parse this file as a character card."
  );
}

function downloadFilename(name: string, ext: "json" | "png"): string {
  const base =
    name
      .trim()
      .replace(/[^\w.-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "character";
  return `${base}.${ext}`;
}

/**
 * Bottom-right panel for a Character chat: lists the JSON character sheets in
 * the workspace output/ directory and their sections. Sheet state lives in the
 * parent (`useCharacterSheet`) so the editor overlay and this list always show
 * the same, immediately-updated card.
 */
export function CharacterPanel({
  sheet,
  activeSectionId,
  onEditSection,
  report = null,
  onDismissReport,
}: {
  sheet: CharacterPanelSheetState;
  activeSectionId: string | null;
  onEditSection: (section: CharacterSection) => void;
  report?: CharacterChangeReport | null;
  onDismissReport?: () => void;
}) {
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState("");
  const [healthOpen, setHealthOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragDepth, setDragDepth] = useState(0);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);

  const {
    files,
    selectedPath,
    card,
    loading,
    creating,
    error,
    reload,
    selectFile,
    createSheet,
    health = null,
    invalidFiles = [],
    sessionId = null,
  } = sheet;

  async function submitCreate() {
    const name = newName.trim() || "New Character";
    const ok = await createSheet(name);
    if (ok) {
      setNewName("");
      setShowCreate(false);
    }
  }

  const importFile = useCallback(
    async (file: File) => {
      if (!sessionId || uploading) return;
      const isJson = /\.json$/i.test(file.name);
      const isPng = /\.png$/i.test(file.name);
      const typeOk =
        file.type === "application/json" ||
        file.type === "image/png" ||
        file.type === "";
      if ((!isJson && !isPng) || !typeOk) {
        setUploadError("Only .json or .png character cards can be imported.");
        return;
      }
      setUploading(true);
      setUploadError(null);
      try {
        const form = new FormData();
        form.append("file", file);
        const res = await fetch(`/api/agent/sessions/${sessionId}/character/import`, {
          method: "POST",
          headers: { "X-Requested-With": "ChatInterface" },
          body: form,
        });
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          selected?: { path: string } | null;
        };
        if (!res.ok) throw new Error(data.error ?? "Failed to import character card.");
        if (data.selected?.path) selectFile(data.selected.path);
        else reload();
      } catch (err) {
        setUploadError(
          err instanceof Error ? err.message : "Failed to import character card.",
        );
      } finally {
        setUploading(false);
      }
    },
    [sessionId, uploading, selectFile, reload],
  );

  useEffect(() => {
    if (!exportOpen) return;
    function onPointerDown(event: MouseEvent) {
      if (!exportMenuRef.current?.contains(event.target as Node)) setExportOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setExportOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [exportOpen]);

  function startExport(format: "json" | "png") {
    setExportOpen(false);
    if (!sessionId || !selectedPath) return;
    const url = `/api/agent/sessions/${sessionId}/character/export?path=${encodeURIComponent(
      selectedPath,
    )}&format=${format}`;
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = downloadFilename(card?.name ?? "character", format);
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }

  const hasFiles = (event: React.DragEvent) =>
    Array.from(event.dataTransfer.types).includes("Files");

  const canTransfer = Boolean(sessionId) && !uploading;
  const totalTokens = health?.stats.approxTokens ?? estimateTokens(
    (card?.sections ?? []).map(sectionText).join("\n"),
  );
  const dragging = dragDepth > 0 && canTransfer;

  return (
    <div
      className="relative flex h-full flex-col"
      aria-busy={uploading || undefined}
      onDragEnter={(event) => {
        if (!hasFiles(event) || !canTransfer) return;
        event.preventDefault();
        setDragDepth((depth) => depth + 1);
      }}
      onDragOver={(event) => {
        if (!hasFiles(event) || !canTransfer) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(event) => {
        if (!canTransfer) return;
        event.preventDefault();
        setDragDepth((depth) => Math.max(0, depth - 1));
      }}
      onDrop={(event) => {
        if (!hasFiles(event) || !canTransfer) return;
        event.preventDefault();
        setDragDepth(0);
        const file = event.dataTransfer.files?.[0];
        if (file) void importFile(file);
      }}
      onDragEnd={() => setDragDepth(0)}
    >
      <div className="flex items-center gap-1 border-b border-line px-3 py-2">
        <BookOpen className="mt-px h-3.5 w-3.5 shrink-0 text-agent" />
        <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-agent">
          Sections
        </span>
        {card && (
          <span className="min-w-0 truncate font-mono text-[10px] text-slate-600">
            {plural(card.sections.length, "section", "sections")}
          </span>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <button
            onClick={reload}
            className={ICON_BUTTON_CLASS}
            title="Refresh sections"
            aria-label="Refresh sections"
            disabled={loading}
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </button>
          <button
            onClick={() => setShowCreate((value) => !value)}
            className={cn(
              "rounded-sm p-1 transition hover:bg-surface-soft hover:text-white",
              showCreate ? "bg-surface-soft text-white" : "text-slate-500",
            )}
            title="New character sheet"
            aria-label="New character sheet"
            aria-expanded={showCreate}
          >
            <FilePlus2 className="h-3.5 w-3.5" />
          </button>
          <button
            onClick={() => fileInputRef.current?.click()}
            className={ICON_BUTTON_CLASS}
            title={sessionId ? "Import character card (.json or .png)" : "Import unavailable"}
            aria-label="Import character card"
            disabled={!sessionId || uploading}
          >
            {uploading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Upload className="h-3.5 w-3.5" />
            )}
          </button>
          <div ref={exportMenuRef} className="relative">
            <button
              onClick={() => setExportOpen((value) => !value)}
              className={cn(
                "rounded-sm p-1 transition hover:bg-surface-soft hover:text-white disabled:opacity-40",
                exportOpen ? "bg-surface-soft text-white" : "text-slate-500",
              )}
              title="Export character card"
              aria-label="Export character card"
              aria-haspopup="menu"
              aria-expanded={exportOpen}
              disabled={!sessionId || !selectedPath || uploading}
            >
              <Download className="h-3.5 w-3.5" />
            </button>
            {exportOpen && (
              <div
                role="menu"
                aria-label="Export format"
                className="absolute right-0 top-full z-30 mt-1 w-32 border border-line-strong bg-surface py-1"
              >
                <button
                  role="menuitem"
                  onClick={() => startExport("json")}
                  className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left font-mono text-[11px] text-slate-300 transition hover:bg-surface-soft hover:text-white"
                >
                  <Braces className="h-3 w-3 text-slate-500" /> JSON
                </button>
                <button
                  role="menuitem"
                  onClick={() => startExport("png")}
                  className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left font-mono text-[11px] text-slate-300 transition hover:bg-surface-soft hover:text-white"
                >
                  <Download className="h-3 w-3 text-slate-500" /> PNG
                </button>
              </div>
            )}
          </div>
          <button
            onClick={() => setContextOpen(true)}
            className={ICON_BUTTON_CLASS}
            title="Preview prompt context"
            aria-label="Preview prompt context"
            disabled={!sessionId || !selectedPath}
          >
            <Braces className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept=".json,.png,application/json,image/png"
        className="hidden"
        tabIndex={-1}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void importFile(file);
        }}
      />

      {showCreate && (
        <form
          className="flex items-center gap-1.5 border-b border-line bg-surface-soft/50 px-2 py-2"
          onSubmit={(event) => {
            event.preventDefault();
            void submitCreate();
          }}
        >
          <input
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            placeholder="Character name"
            autoFocus
            className="min-w-0 flex-1 border border-line bg-background px-2 py-1 text-xs text-white outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1"
          />
          <button
            type="submit"
            disabled={creating}
            className="inline-flex items-center gap-1 border border-agent bg-agent px-2 py-1 font-mono text-[10px] font-semibold text-[#17102b] disabled:opacity-50"
          >
            {creating ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plus className="h-3 w-3" />}
            Create
          </button>
        </form>
      )}

      {(uploadError || (uploading && !files.length)) && (
        <div
          role={uploadError ? "alert" : undefined}
          className={cn(
            "flex items-start gap-2 border-b border-line px-2 py-1.5 font-mono text-[10px]",
            uploadError ? "bg-danger/10 text-danger" : "bg-surface-soft/40 text-slate-500",
          )}
        >
          {uploadError ? (
            <>
              <span className="min-w-0 flex-1">{uploadError}</span>
              <button
                onClick={() => setUploadError(null)}
                className="shrink-0 underline decoration-danger/40 underline-offset-2"
                aria-label="Dismiss import error"
              >
                dismiss
              </button>
            </>
          ) : (
            <>
              <Loader2 className="mt-px h-3 w-3 shrink-0 animate-spin" />
              Importing character card…
            </>
          )}
        </div>
      )}

      {files.length > 1 && (
        <div className="border-b border-line px-2 py-1.5">
          <select
            value={selectedPath ?? ""}
            onChange={(event) => selectFile(event.target.value)}
            aria-label="Character sheet"
            className="w-full cursor-pointer border border-line bg-background px-2 py-1 font-mono text-[11px] text-slate-200 outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1"
          >
            {files.map((file) => (
              <option key={file.path} value={file.path}>
                {file.name}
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

        {!loading && files.length === 0 && !card && !error && (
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
            <div className="mb-1.5 px-1">
              <div className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-white">
                  {card.name}
                </span>
                {loading && (
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin text-slate-600" />
                )}
                <span
                  className="shrink-0 font-mono text-[9px] text-slate-600"
                  title="Approximate character-card token count"
                >
                  ~{totalTokens.toLocaleString("en-US")} tok
                </span>
              </div>
              {health && (
                <HealthBadge
                  health={health}
                  sections={card.sections}
                  open={healthOpen}
                  onToggle={() => setHealthOpen((value) => !value)}
                  onEditSection={onEditSection}
                />
              )}
            </div>

            {report && (
              <CharacterChangeReportPanel report={report} onDismiss={onDismissReport} />
            )}

            <div className="space-y-0.5">
              {card.sections.map((section) => {
                const Icon = sectionIcon(section);
                const active = section.id === activeSectionId;
                return (
                  <button
                    key={section.id}
                    onClick={() => onEditSection(section)}
                    aria-current={active ? "true" : undefined}
                    className={cn(
                      "group flex w-full items-start gap-2 border px-2 py-1.5 text-left transition",
                      active
                        ? "border-agent/40 bg-agent/10"
                        : "border-transparent hover:border-line hover:bg-surface-soft",
                    )}
                  >
                    <Icon
                      className={cn(
                        "mt-0.5 h-3.5 w-3.5 shrink-0 transition",
                        active ? "text-agent" : "text-agent/70",
                      )}
                    />
                    <div className="min-w-0 flex-1">
                      <div
                        className={cn(
                          "truncate text-xs font-medium",
                          active ? "text-white" : "text-slate-100",
                        )}
                      >
                        {section.label}
                      </div>
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-slate-500">
                          {sectionSummary(section)}
                        </span>
                        <span className="shrink-0 font-mono text-[9px] text-slate-600">
                          ~{sectionTokens(section, health)} tok
                        </span>
                      </div>
                    </div>
                    <Pencil
                      className={cn(
                        "mt-0.5 h-3 w-3 shrink-0 text-slate-600 transition",
                        active ? "opacity-100" : "opacity-0 group-hover:opacity-100",
                      )}
                    />
                  </button>
                );
              })}
            </div>
          </>
        )}

        {invalidFiles.length > 0 && (
          <div className="mt-3 border-t border-line pt-2">
            <div className="flex items-center gap-1.5 px-1 pb-1">
              <FileX className="h-3 w-3 shrink-0 text-slate-600" />
              <span className="font-mono text-[9px] font-semibold uppercase tracking-wide text-slate-600">
                Not character cards ({invalidFiles.length})
              </span>
            </div>
            <div className="space-y-1">
              {invalidFiles.map((file) => (
                <div
                  key={file.path}
                  className="border border-line/60 bg-background/40 px-2 py-1"
                  title={file.path}
                >
                  <div className="truncate font-mono text-[10px] text-slate-500">
                    {file.name}
                  </div>
                  <div className="truncate font-mono text-[9px] text-slate-600">
                    {parseErrorFor(file)}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {error && (
          <div className="mt-2 flex items-start gap-2 border border-danger/40 bg-danger/10 px-2 py-1.5 font-mono text-[10px] text-danger">
            <span className="min-w-0 flex-1">{error}</span>
            <button
              onClick={reload}
              className="shrink-0 underline decoration-danger/40 underline-offset-2 transition hover:decoration-danger"
            >
              retry
            </button>
          </div>
        )}
      </div>

      {dragging && (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center border-2 border-dashed border-agent bg-background/85 p-4 backdrop-blur-sm">
          <div className="flex flex-col items-center gap-2 text-center">
            <Upload className="h-6 w-6 text-agent" />
            <p className="font-mono text-xs font-semibold text-white">
              Drop a character card to import
            </p>
            <p className="font-mono text-[10px] text-slate-500">.json or .png</p>
          </div>
        </div>
      )}

      {contextOpen && sessionId && selectedPath && (
        <CharacterContextModal
          sessionId={sessionId}
          filePath={selectedPath}
          onClose={() => setContextOpen(false)}
        />
      )}
    </div>
  );
}

// ── Health badge ─────────────────────────────────────────────────────────────

function issueIcon(issue: CharacterIssue) {
  if (issue.severity === "error") return CircleAlert;
  if (issue.severity === "warning") return AlertTriangle;
  return Info;
}

function issueTone(issue: CharacterIssue): string {
  if (issue.severity === "error") return "text-danger";
  if (issue.severity === "warning") return "text-warn";
  return "text-agent";
}

function HealthBadge({
  health,
  sections,
  open,
  onToggle,
  onEditSection,
}: {
  health: CharacterHealth;
  sections: CharacterSection[];
  open: boolean;
  onToggle: () => void;
  onEditSection: (section: CharacterSection) => void;
}) {
  const hasErrors = health.errors > 0;
  const hasWarnings = health.warnings > 0;
  const tone = hasErrors
    ? "border-danger/40 bg-danger/10 text-danger"
    : hasWarnings
      ? "border-warn/40 bg-warn/10 text-warn"
      : "border-ok/40 bg-ok/10 text-ok";
  const Icon = hasErrors ? CircleAlert : hasWarnings ? AlertTriangle : CircleCheck;
  const issueCount = health.errors + health.warnings;
  const stateLabel = hasErrors
    ? plural(health.errors, "error", "errors")
    : hasWarnings
      ? plural(health.warnings, "warning", "warnings")
      : "OK";

  return (
    <div className="mt-1">
      <button
        onClick={onToggle}
        aria-expanded={open}
        aria-label={`Card health: ${stateLabel}, score ${health.score}. ${
          open ? "Hide" : "Show"
        } issues.`}
        className={cn(
          "flex w-full items-center gap-1.5 border px-1.5 py-1 font-mono text-[10px] transition",
          tone,
        )}
      >
        <Icon className="h-3 w-3 shrink-0" />
        <span className="min-w-0 truncate font-semibold">{stateLabel}</span>
        {hasWarnings && hasErrors && (
          <span className="shrink-0 opacity-70">
            · {plural(health.warnings, "warn", "warns")}
          </span>
        )}
        <span className="ml-auto shrink-0 opacity-80">score {health.score}</span>
        <ChevronDown
          className={cn("h-3 w-3 shrink-0 transition", open && "rotate-180")}
        />
      </button>

      {open && (
        <div className="border border-t-0 border-line bg-background/60">
          {issueCount === 0 && health.issues.length === 0 ? (
            <p className="px-2 py-1.5 font-mono text-[10px] text-slate-500">
              No issues found.
            </p>
          ) : (
            <ul className="max-h-56 overflow-y-auto py-1">
              {health.issues.map((issue) => {
                const IssueIcon = issueIcon(issue);
                const target = issue.sectionId
                  ? sections.find((section) => section.id === issue.sectionId)
                  : undefined;
                const body = (
                  <>
                    <IssueIcon
                      className={cn("mt-px h-3 w-3 shrink-0", issueTone(issue))}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-[10px] leading-snug text-slate-300">
                        {issue.message}
                      </div>
                      {issue.hint && (
                        <div className="mt-0.5 font-mono text-[9px] leading-snug text-slate-600">
                          {issue.hint}
                        </div>
                      )}
                    </div>
                    {target && (
                      <Pencil className="mt-px h-2.5 w-2.5 shrink-0 text-slate-600" />
                    )}
                  </>
                );
                return (
                  <li key={issue.id}>
                    {target ? (
                      <button
                        onClick={() => onEditSection(target)}
                        className="flex w-full items-start gap-1.5 px-2 py-1 text-left transition hover:bg-surface-soft focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-[-2px]"
                        aria-label={`${issue.message} Open ${target.label}`}
                      >
                        {body}
                      </button>
                    ) : (
                      <div className="flex items-start gap-1.5 px-2 py-1">{body}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

// ── Change report ────────────────────────────────────────────────────────────

function changeBadgeClass(change: "added" | "removed" | "modified"): string {
  if (change === "added") return "border-ok/40 bg-ok/10 text-ok";
  if (change === "removed") return "border-danger/40 bg-danger/10 text-danger";
  return "border-warn/40 bg-warn/10 text-warn";
}

function signed(value: number): string {
  return value > 0 ? `+${value}` : `${value}`;
}

function CharacterChangeReportPanel({
  report,
  onDismiss,
}: {
  report: CharacterChangeReport;
  onDismiss?: () => void;
}) {
  const [open, setOpen] = useState(true);
  const reportKey = `${report.summary}|${report.changes.length}|${report.approxTokensAfter}|${report.charsAfter}`;
  const lastKeyRef = useRef(reportKey);

  useEffect(() => {
    if (lastKeyRef.current === reportKey) return;
    lastKeyRef.current = reportKey;
    setOpen(true);
  }, [reportKey]);

  const tokenDelta = report.approxTokensAfter - report.approxTokensBefore;

  return (
    <div className="mb-2 border border-line bg-background/50">
      <div className="flex items-center gap-1.5 px-2 py-1.5">
        <button
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <ChevronRight
            className={cn("h-3 w-3 shrink-0 text-slate-500 transition", open && "rotate-90")}
          />
          <span className="font-mono text-[9px] font-semibold uppercase tracking-wide text-agent">
            Recent agent changes
          </span>
          <span className="shrink-0 font-mono text-[9px] text-slate-600">
            {signed(tokenDelta)} tok
          </span>
        </button>
        {onDismiss && (
          <button
            onClick={onDismiss}
            className="shrink-0 rounded-sm p-0.5 text-slate-600 transition hover:text-white"
            aria-label="Dismiss change report"
            title="Dismiss"
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </div>

      {open && (
        <div className="border-t border-line px-2 py-1.5">
          <p className="font-mono text-[10px] leading-snug text-slate-400">
            {report.summary}
          </p>
          {report.changes.length === 0 ? (
            <p className="mt-1 font-mono text-[10px] text-slate-600">
              No structured changes.
            </p>
          ) : (
            <ul className="mt-1.5 space-y-1.5">
              {report.changes.map((change, index) => (
                <li
                  key={`${change.sectionId}-${change.change}-${index}`}
                  className="border border-line/70 px-1.5 py-1"
                >
                  <div className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 truncate text-[10px] font-medium text-slate-200">
                      {change.label}
                    </span>
                    <span
                      className={cn(
                        "shrink-0 border px-1 font-mono text-[8px] uppercase tracking-wide",
                        changeBadgeClass(change.change),
                      )}
                    >
                      {change.change}
                    </span>
                    {typeof change.added === "number" && change.added > 0 && (
                      <span className="shrink-0 font-mono text-[9px] text-ok">
                        +{change.added}
                      </span>
                    )}
                    {typeof change.removed === "number" && change.removed > 0 && (
                      <span className="shrink-0 font-mono text-[9px] text-danger">
                        -{change.removed}
                      </span>
                    )}
                  </div>
                  {(change.beforePreview || change.afterPreview) && (
                    <div className="mt-1 grid gap-1 sm:grid-cols-2">
                      {change.beforePreview && (
                        <div className="min-w-0">
                          <div className="font-mono text-[8px] uppercase tracking-wide text-slate-600">
                            Before
                          </div>
                          <div className="max-h-14 overflow-hidden whitespace-pre-wrap break-words font-mono text-[9px] leading-snug text-slate-500">
                            {change.beforePreview}
                          </div>
                        </div>
                      )}
                      {change.afterPreview && (
                        <div className="min-w-0">
                          <div className="font-mono text-[8px] uppercase tracking-wide text-slate-600">
                            After
                          </div>
                          <div className="max-h-14 overflow-hidden whitespace-pre-wrap break-words font-mono text-[9px] leading-snug text-slate-400">
                            {change.afterPreview}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

// ── Editor overlay ───────────────────────────────────────────────────────────

type TextDraft = { kind: "text"; text: string };
type ListDraft = { kind: "list"; values: string[] };
type LoreDraft = { kind: "lorebook"; entries: LoreEntryDraft[] };
type SectionDraft = TextDraft | ListDraft | LoreDraft;

// Only sections the user actually touched keep a draft. Untouched sections
// render straight from the live card, so an agent edit arriving while the
// editor is open is reflected instead of being saved back over.
type DraftEntry = { draft: SectionDraft; touched: boolean };

function makeDraft(section: CharacterSection): SectionDraft {
  if (section.kind === "text") return { kind: "text", text: section.value };
  if (section.kind === "list") return { kind: "list", values: [...section.values] };
  return { kind: "lorebook", entries: section.entries.map(toDraft) };
}

function sectionEdits(section: CharacterSection, draft: SectionDraft): CharacterEdit[] {
  if (section.kind === "text" && draft.kind === "text") {
    return draft.text === section.value
      ? []
      : [{ op: "set", path: section.path, value: draft.text }];
  }
  if (section.kind === "list" && draft.kind === "list") {
    return JSON.stringify(draft.values) === JSON.stringify(section.values)
      ? []
      : [{ op: "set", path: section.path, value: draft.values }];
  }
  if (section.kind === "lorebook" && draft.kind === "lorebook") {
    return buildLorebookEdits(section, draft.entries);
  }
  return [];
}

/**
 * Overlay editor for the character sheet. All sections are reachable from the
 * sidebar inside the modal, drafts are kept per section while it is open (so
 * switching tabs never drops edits), and one Save sends every changed section
 * in a single targeted edit batch. The PUT response is handed back to the
 * shared sheet state, so closing and reopening never shows stale values.
 */
export function SectionEditorOverlay({
  sessionId,
  filePath,
  cardName,
  sections,
  section,
  onSelectSection,
  onClose,
  onSaved,
}: {
  sessionId: string;
  filePath: string;
  cardName: string;
  sections: CharacterSection[];
  section: CharacterSection;
  onSelectSection: (sectionId: string) => void;
  onClose: () => void;
  onSaved: (card: CharacterSheet, health?: CharacterHealth) => void;
}) {
  const dialogRef = useFocusTrap<HTMLDivElement>(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingClose, setConfirmingClose] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, DraftEntry>>({});

  const dirtySections = useMemo(
    () =>
      sections.filter((s) => {
        const entry = drafts[s.id];
        return !!entry?.touched && sectionEdits(s, entry.draft).length > 0;
      }),
    [sections, drafts],
  );
  const dirtyCount = dirtySections.length;

  // Follow the live card: when the agent (or another surface) updates a
  // section we did not touch, the editor already shows the new value. If we
  // have drafts, surface that the card changed underneath us instead of
  // overwriting either side. The baseline is refreshed on the first edit (so
  // earlier remote updates are not reported) and after a save.
  const liveSignature = useMemo(() => JSON.stringify(sections), [sections]);
  const [baselineSignature, setBaselineSignature] = useState(liveSignature);
  const liveChanged = dirtyCount > 0 && liveSignature !== baselineSignature;

  const updateDraft = useCallback(
    (section: CharacterSection, next: SectionDraft) => {
      setSaved(false);
      setError(null);
      if (dirtyCount === 0) setBaselineSignature(liveSignature);
      // Reverting a section back to its stored value clears the touched flag, so
      // it follows later agent edits again instead of being written back.
      // Lorebooks skip the diff here (it walks every entry on each keystroke).
      const changed =
        section.kind === "lorebook" || sectionEdits(section, next).length > 0;
      setDrafts((prev) => ({ ...prev, [section.id]: { draft: next, touched: changed } }));
    },
    [dirtyCount, liveSignature],
  );

  useEffect(() => {
    if (dirtyCount === 0) return;
    function onBeforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirtyCount]);

  const draftEntry = drafts[section.id];
  const draft = draftEntry?.touched ? draftEntry.draft : makeDraft(section);

  const collectEdits = useCallback(() => {
    const edits: CharacterEdit[] = [];
    for (const s of sections) {
      const entry = drafts[s.id];
      if (!entry?.touched) continue;
      edits.push(...sectionEdits(s, entry.draft));
    }
    return edits;
  }, [sections, drafts]);

  const requestClose = useCallback(() => {
    if (saving) return;
    if (dirtyCount > 0) setConfirmingClose(true);
    else onClose();
  }, [saving, dirtyCount, onClose]);

  const save = useCallback(async () => {
    if (saving) return;
    const edits = collectEdits();
    if (edits.length === 0) return;
    setSaving(true);
    setError(null);
    setConfirmingClose(false);
    try {
      const res = await fetch(`/api/agent/sessions/${sessionId}/character`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "ChatInterface",
        },
        body: JSON.stringify({ path: filePath, edits }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        selected?: { path: string; card: CharacterSheet; health?: CharacterHealth } | null;
      };
      if (!res.ok || !data.selected) {
        throw new Error(data.error ?? "Failed to save.");
      }
      // Stay open: the parent applies this exact card (and the fresh health
      // from the PUT), so the editor and the section rail show the saved
      // values immediately with no reload race.
      onSaved(data.selected.card, data.selected.health);
      setDrafts({});
      setSaved(true);
      setBaselineSignature(JSON.stringify(data.selected.card.sections));
    } catch (err) {
      setSaved(false);
      setError(err instanceof Error ? err.message : "Failed to save.");
    } finally {
      setSaving(false);
    }
  }, [saving, collectEdits, sessionId, filePath, onSaved]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        if (confirmingClose) setConfirmingClose(false);
        else requestClose();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === "s" || e.key === "S")) {
        e.preventDefault();
        void save();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [confirmingClose, requestClose, save]);

  return (
    <div
      className="animate-overlay-in fixed inset-0 z-50 flex items-center justify-center bg-background/85 p-2 backdrop-blur-sm sm:p-4"
      onClick={requestClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`Edit ${section.label}`}
        className="animate-drawer-in relative flex h-[94vh] w-full max-w-5xl flex-col overflow-hidden border border-line-strong bg-surface sm:h-auto sm:max-h-[92vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-line px-4 py-2.5">
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-semibold text-white">{cardName}</span>
              <ChevronRight className="h-3 w-3 shrink-0 text-slate-600" />
              <span className="truncate text-sm text-slate-300">{section.label}</span>
              {dirtyCount > 0 && (
                <span className="ml-1 shrink-0 border border-warn/40 bg-warn/10 px-1.5 py-px font-mono text-[9px] font-semibold uppercase tracking-wide text-warn">
                  {dirtyCount} unsaved
                </span>
              )}
              {saved && dirtyCount === 0 && (
                <span className="ml-1 inline-flex shrink-0 items-center gap-1 border border-ok/40 bg-ok/10 px-1.5 py-px font-mono text-[9px] font-semibold uppercase tracking-wide text-ok">
                  <Check className="h-2.5 w-2.5" /> Saved
                </span>
              )}
              {liveChanged && (
                <span
                  className="ml-1 shrink-0 border border-agent/40 bg-agent/10 px-1.5 py-px font-mono text-[9px] font-semibold uppercase tracking-wide text-agent"
                  title="The card changed on disk while you had unsaved edits. Untouched sections follow the new card; your drafts are kept."
                >
                  card updated on disk
                </span>
              )}
            </div>
            <div className="truncate font-mono text-[10px] text-slate-500">{filePath}</div>
          </div>
          <button
            onClick={requestClose}
            className="shrink-0 border border-line bg-surface-soft p-1.5 text-slate-400 transition hover:text-white"
            aria-label="Close editor"
          >
            <X className="mt-px h-4 w-4" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <nav
            aria-label="Character sections"
            className="flex shrink-0 gap-1 overflow-x-auto border-b border-line p-2 md:w-56 md:flex-col md:overflow-y-auto md:border-b-0 md:border-r"
          >
            <div className="hidden px-2 pb-1 font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-500 md:block">
              Sections
            </div>
            {sections.map((s) => {
              const Icon = sectionIcon(s);
              const active = s.id === section.id;
              const changed = dirtySections.includes(s);
              return (
                <button
                  key={s.id}
                  onClick={() => onSelectSection(s.id)}
                  aria-current={active ? "true" : undefined}
                  className={cn(
                    "flex shrink-0 items-center gap-2 whitespace-nowrap border px-2 py-1.5 text-left transition md:shrink md:whitespace-normal",
                    active
                      ? "border-agent/40 bg-agent/10"
                      : "border-transparent hover:border-line hover:bg-surface-soft",
                  )}
                >
                  <Icon
                    className={cn(
                      "h-3.5 w-3.5 shrink-0",
                      active ? "text-agent" : "text-agent/60",
                    )}
                  />
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate text-xs",
                      active ? "font-semibold text-white" : "text-slate-300",
                    )}
                  >
                    {s.label}
                  </span>
                  {changed && (
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn"
                      title="Unsaved changes"
                      aria-label="Unsaved changes"
                    />
                  )}
                </button>
              );
            })}
          </nav>

          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <div key={section.id}>
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-500">
                  {section.label}
                </span>
                <span className="truncate font-mono text-[10px] text-slate-600">
                  {sectionSummary(section)}
                </span>
              </div>

              {section.kind === "text" && draft.kind === "text" && (
                <>
                  {section.description && (
                    <p className="mb-2 font-mono text-[10px] leading-relaxed text-slate-500">
                      {section.description}
                    </p>
                  )}
                  <textarea
                    value={draft.text}
                    onChange={(e) =>
                      updateDraft(section, { kind: "text", text: e.target.value })
                    }
                    rows={section.rows ?? 14}
                    aria-label={section.label}
                    placeholder={`Write the character's ${section.label.toLowerCase()}…`}
                    className={cn(
                      "w-full resize-y border border-line bg-background px-2.5 py-2 text-xs leading-relaxed text-slate-200 outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1",
                      section.mono ? "font-mono" : "font-sans",
                    )}
                  />
                  <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-slate-600">
                    <span>~{estimateTokens(draft.text)} tok</span>
                    <span>{plural(draft.text.length, "character", "characters")}</span>
                  </div>
                </>
              )}

              {section.kind === "list" && draft.kind === "list" && (
                <ListEditor
                  values={draft.values}
                  itemLabel={section.itemLabel}
                  addLabel={section.addLabel}
                  emptyLabel={section.emptyLabel}
                  onChange={(values) =>
                    updateDraft(section, { kind: "list", values })
                  }
                />
              )}

              {section.kind === "lorebook" && draft.kind === "lorebook" && (
                <LorebookEditor
                  entries={draft.entries}
                  onChange={(entries) =>
                    updateDraft(section, { kind: "lorebook", entries })
                  }
                />
              )}
            </div>

            {error && (
              <div
                role="alert"
                className="mt-3 flex items-start gap-2 border border-danger/40 bg-danger/10 px-3 py-2 font-mono text-xs text-danger"
              >
                <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" />
                {error}
              </div>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line px-4 py-2.5">
          <span
            className={cn(
              "font-mono text-[10px]",
              saving
                ? "text-slate-500"
                : dirtyCount > 0
                  ? "text-warn"
                  : saved
                    ? "text-ok"
                    : "text-slate-600",
            )}
            aria-live="polite"
          >
            {saving
              ? "Saving…"
              : dirtyCount > 0
                ? `${plural(dirtyCount, "section", "sections")} changed`
                : saved
                  ? "Saved"
                  : "No changes"}
          </span>
          <span className="ml-auto hidden font-mono text-[10px] text-slate-600 sm:inline">
            Ctrl/⌘+S to save · Esc to close
          </span>
          <button
            onClick={requestClose}
            disabled={saving}
            className="border border-line bg-surface-soft px-3 py-1.5 font-mono text-[11px] text-slate-400 transition hover:border-line-strong hover:text-white disabled:opacity-50"
          >
            {dirtyCount > 0 ? "Cancel" : "Close"}
          </button>
          <button
            onClick={() => void save()}
            disabled={saving || dirtyCount === 0}
            className="inline-flex items-center gap-1.5 border border-agent bg-agent px-3 py-1.5 font-mono text-[11px] font-semibold text-[#17102b] transition hover:bg-agent/90 disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
            Save
          </button>
        </div>

        {confirmingClose && (
          <div className="animate-overlay-in absolute inset-0 z-10 flex items-center justify-center bg-background/80 p-4 backdrop-blur-sm">
            <div
              role="alertdialog"
              aria-modal="true"
              aria-label="Discard unsaved changes"
              className="w-full max-w-sm border border-line-strong bg-surface p-4"
            >
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <AlertTriangle className="h-4 w-4 text-warn" />
                Discard unsaved changes?
              </div>
              <p className="mt-1.5 text-xs text-slate-400">
                {plural(dirtyCount, "section has", "sections have")} edits that were not saved.
              </p>
              <div className="mt-4 flex justify-end gap-2">
                <button
                  onClick={() => setConfirmingClose(false)}
                  className="border border-line bg-surface-soft px-3 py-1.5 font-mono text-[11px] text-slate-300 transition hover:border-line-strong hover:text-white"
                >
                  Keep editing
                </button>
                <button
                  onClick={onClose}
                  className="border border-danger/50 bg-danger/15 px-3 py-1.5 font-mono text-[11px] font-semibold text-danger transition hover:bg-danger/25"
                >
                  Discard
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ListEditor({
  values,
  itemLabel,
  addLabel,
  emptyLabel,
  onChange,
}: {
  values: string[];
  itemLabel?: string;
  addLabel?: string;
  emptyLabel?: string;
  onChange: (values: string[]) => void;
}) {
  const item = itemLabel ?? "Item";
  const itemLower = item.toLowerCase();
  const rows = itemLower === "tag" ? 2 : 4;
  return (
    <div className="space-y-2">
      {values.length === 0 && (
        <div className="border border-dashed border-line px-3 py-6 text-center font-mono text-[11px] text-slate-600">
          {emptyLabel ?? `No ${itemLower}s yet — add one below.`}
        </div>
      )}
      {values.map((value, index) => (
        <div key={index} className="border border-line bg-background">
          <div className="flex items-center justify-between gap-2 border-b border-line px-2.5 py-1.5">
            <span className="font-mono text-[10px] font-semibold uppercase tracking-wide text-slate-500">
              {item} {index + 1}
            </span>
            <button
              onClick={() => onChange(values.filter((_, i) => i !== index))}
              className="rounded-sm p-0.5 text-danger/70 transition hover:text-danger"
              title={`Remove ${itemLower} ${index + 1}`}
              aria-label={`Remove ${itemLower} ${index + 1}`}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
          <textarea
            value={value}
            onChange={(e) => {
              const next = [...values];
              next[index] = e.target.value;
              onChange(next);
            }}
            rows={rows}
            aria-label={`${item} ${index + 1}`}
            placeholder={`${item} text…`}
            className="w-full resize-y bg-background px-2.5 py-2 font-mono text-xs leading-relaxed text-slate-200 outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-[-2px]"
          />
        </div>
      ))}
      <button
        onClick={() => onChange([...values, ""])}
        className="inline-flex items-center gap-1.5 border border-line bg-surface-soft px-2.5 py-1.5 font-mono text-[11px] text-slate-300 transition hover:border-line-strong hover:text-white"
      >
        <Plus className="mt-px h-3 w-3" /> {addLabel ?? `Add ${itemLower}`}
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

function parsePosition(text: string): string | number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  return /^-?\d+$/.test(trimmed) ? Number(trimmed) : trimmed;
}

function parseNullableNumber(text: string): number | null {
  if (!text.trim()) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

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
    comment: entry.comment,
    selective: entry.selective,
    position: entry.position,
    depth: entry.depth,
    probability: entry.probability,
    caseSensitive: entry.caseSensitive,
    useRegex: entry.useRegex,
    role: entry.role,
    group: entry.group,
    automationId: entry.automationId,
    excludeRecursion: entry.excludeRecursion,
    matchWholeWords: entry.matchWholeWords,
    extensions: entry.extensions,
  };
}

function splitKeys(text: string): string[] {
  return text
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function entryToObject(draft: LoreEntryDraft): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    name: draft.name,
    keys: splitKeys(draft.keysText),
    secondary_keys: splitKeys(draft.secondaryText),
    content: draft.content,
    enabled: draft.enabled,
    constant: draft.constant,
    insertion_order: draft.insertionOrder,
    priority: draft.priority,
    comment: draft.comment,
    selective: draft.selective,
    position: draft.position,
    depth: draft.depth,
    probability: draft.probability,
    case_sensitive: draft.caseSensitive,
    use_regex: draft.useRegex,
    role: draft.role,
    group: draft.group,
    automation_id: draft.automationId,
    exclude_recursion: draft.excludeRecursion,
    match_whole_words: draft.matchWholeWords,
  };
  if (draft.extensions) entry.extensions = draft.extensions;
  return entry;
}

// Draft keys intentionally mirror CharacterLoreEntry property names; only the
// comma-separated key fields and position/role need normalization.
const LORE_FIELD_MAP: Array<{ draft: keyof LoreEntryDraft; json: string }> = [
  { draft: "name", json: "name" },
  { draft: "keysText", json: "keys" },
  { draft: "secondaryText", json: "secondary_keys" },
  { draft: "content", json: "content" },
  { draft: "enabled", json: "enabled" },
  { draft: "constant", json: "constant" },
  { draft: "insertionOrder", json: "insertion_order" },
  { draft: "priority", json: "priority" },
  { draft: "comment", json: "comment" },
  { draft: "selective", json: "selective" },
  { draft: "position", json: "position" },
  { draft: "depth", json: "depth" },
  { draft: "probability", json: "probability" },
  { draft: "caseSensitive", json: "case_sensitive" },
  { draft: "useRegex", json: "use_regex" },
  { draft: "role", json: "role" },
  { draft: "group", json: "group" },
  { draft: "automationId", json: "automation_id" },
  { draft: "excludeRecursion", json: "exclude_recursion" },
  { draft: "matchWholeWords", json: "match_whole_words" },
];

function draftValueFor(draft: LoreEntryDraft, key: keyof LoreEntryDraft): unknown {
  if (key === "keysText") return splitKeys(draft.keysText);
  if (key === "secondaryText") return splitKeys(draft.secondaryText);
  if (key === "role") return draft.role && draft.role.trim() ? draft.role.trim() : null;
  return draft[key];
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
    for (const { draft: draftKey, json: jsonKey } of LORE_FIELD_MAP) {
      const nextValue = draftValueFor(draft, draftKey);
      const prevValue = (original as unknown as Record<string, unknown>)[draftKey];
      if (JSON.stringify(nextValue) !== JSON.stringify(prevValue)) {
        edits.push({
          op: "set",
          path: [...section.entriesPath, draft.originalIndex, jsonKey],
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
    edits.push({ op: "remove", path: section.entriesPath, index });
  }

  // 3. New entries appended at the end.
  for (const draft of drafts) {
    if (draft.originalIndex !== null || draft.removed) continue;
    edits.push({
      op: "insert",
      path: section.entriesPath,
      index: Number.MAX_SAFE_INTEGER,
      value: entryToObject(draft),
    });
  }

  return edits;
}

const ADVANCED_ROLES = ["system", "user", "assistant"] as const;

function LorebookEditor({
  entries,
  onChange,
}: {
  entries: LoreEntryDraft[];
  onChange: (entries: LoreEntryDraft[]) => void;
}) {
  const visible = entries.filter((entry) => !entry.removed);
  const [openKey, setOpenKey] = useState<string | null>(visible[0]?.key ?? null);
  const [advancedKey, setAdvancedKey] = useState<string | null>(null);

  function update(key: string, patch: Partial<LoreEntryDraft>) {
    onChange(entries.map((entry) => (entry.key === key ? { ...entry, ...patch } : entry)));
  }

  function remove(key: string) {
    onChange(entries.map((entry) => (entry.key === key ? { ...entry, removed: true } : entry)));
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
        comment: "",
        selective: false,
        position: null,
        depth: null,
        probability: null,
        caseSensitive: false,
        useRegex: false,
        role: null,
        group: "",
        automationId: "",
        excludeRecursion: false,
        matchWholeWords: false,
        extensions: null,
      },
    ]);
    setOpenKey(key);
  }

  return (
    <div className="space-y-2">
      {visible.length === 0 && (
        <div className="border border-dashed border-line px-3 py-6 text-center font-mono text-[11px] text-slate-600">
          No lorebook entries yet — add one below.
        </div>
      )}
      {visible.map((entry) => {
        const open = openKey === entry.key;
        const advanced = advancedKey === entry.key;
        return (
          <div key={entry.key} className="border border-line bg-background">
            <div className="flex items-center gap-2 px-2.5 py-2">
              <button
                onClick={() => setOpenKey(open ? null : entry.key)}
                aria-expanded={open}
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
              >
                <ChevronRight
                  className={cn(
                    "h-3.5 w-3.5 shrink-0 text-slate-500 transition",
                    open && "rotate-90",
                  )}
                />
                <span className="truncate text-xs font-medium text-slate-100">
                  {entry.name || "(unnamed entry)"}
                </span>
                {entry.constant && (
                  <span className="shrink-0 border border-agent/40 px-1 font-mono text-[9px] text-agent">
                    constant
                  </span>
                )}
                {!entry.enabled && (
                  <span className="shrink-0 border border-line-strong px-1 font-mono text-[9px] text-slate-500">
                    disabled
                  </span>
                )}
              </button>
              <button
                onClick={() => remove(entry.key)}
                className="rounded-sm p-1 text-danger/70 transition hover:text-danger"
                title="Remove entry"
                aria-label="Remove entry"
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
                    placeholder="Entry name"
                    className={INPUT_CLASS}
                  />
                </Field>
                <Field label="Primary keys (comma-separated)">
                  <input
                    value={entry.keysText}
                    onChange={(e) => update(entry.key, { keysText: e.target.value })}
                    placeholder="sword, blade"
                    className={cn(INPUT_CLASS, "font-mono")}
                  />
                </Field>
                <Field label="Secondary keys (comma-separated)">
                  <input
                    value={entry.secondaryText}
                    onChange={(e) => update(entry.key, { secondaryText: e.target.value })}
                    placeholder="optional"
                    className={cn(INPUT_CLASS, "font-mono")}
                  />
                </Field>
                <Field label="Content">
                  <textarea
                    value={entry.content}
                    onChange={(e) => update(entry.key, { content: e.target.value })}
                    rows={5}
                    placeholder="Lore text injected when a key matches…"
                    className={cn(INPUT_CLASS, "resize-y py-1 font-mono leading-relaxed text-slate-200")}
                  />
                </Field>
                <div className="flex flex-wrap items-center gap-4">
                  <CheckField
                    label="enabled"
                    checked={entry.enabled}
                    onChange={(checked) => update(entry.key, { enabled: checked })}
                  />
                  <CheckField
                    label="constant"
                    checked={entry.constant}
                    onChange={(checked) => update(entry.key, { constant: checked })}
                  />
                  <label className="flex items-center gap-1.5 font-mono text-[11px] text-slate-400">
                    order
                    <input
                      type="number"
                      value={entry.insertionOrder}
                      onChange={(e) =>
                        update(entry.key, { insertionOrder: Number(e.target.value) || 0 })
                      }
                      className="w-16 border border-line bg-surface px-1.5 py-0.5 text-xs text-white outline-none"
                    />
                  </label>
                  <label className="flex items-center gap-1.5 font-mono text-[11px] text-slate-400">
                    priority
                    <input
                      type="number"
                      value={entry.priority}
                      onChange={(e) =>
                        update(entry.key, { priority: Number(e.target.value) || 0 })
                      }
                      className="w-16 border border-line bg-surface px-1.5 py-0.5 text-xs text-white outline-none"
                    />
                  </label>
                </div>

                <button
                  onClick={() => setAdvancedKey(advanced ? null : entry.key)}
                  aria-expanded={advanced}
                  className="inline-flex items-center gap-1 font-mono text-[10px] uppercase tracking-wide text-slate-500 transition hover:text-slate-300"
                >
                  <ChevronRight
                    className={cn("h-3 w-3 transition", advanced && "rotate-90")}
                  />
                  Advanced
                </button>

                {advanced && (
                  <div className="space-y-2 border-t border-line pt-2">
                    <div className="grid gap-2 sm:grid-cols-2">
                      <Field label="Position">
                        <input
                          value={entry.position === null ? "" : String(entry.position)}
                          onChange={(e) =>
                            update(entry.key, { position: parsePosition(e.target.value) })
                          }
                          placeholder="before_char, after_char, at_depth…"
                          className={cn(INPUT_CLASS, "font-mono")}
                        />
                      </Field>
                      <Field label="Depth">
                        <input
                          type="number"
                          value={entry.depth ?? ""}
                          onChange={(e) =>
                            update(entry.key, {
                              depth: parseNullableNumber(e.target.value),
                            })
                          }
                          placeholder="none"
                          className={INPUT_CLASS}
                        />
                      </Field>
                      <Field label="Probability (%)">
                        <input
                          type="number"
                          min={0}
                          max={100}
                          value={entry.probability ?? ""}
                          onChange={(e) =>
                            update(entry.key, {
                              probability: parseNullableNumber(e.target.value),
                            })
                          }
                          placeholder="100"
                          className={INPUT_CLASS}
                        />
                      </Field>
                      <Field label="Role">
                        <select
                          value={entry.role ?? ""}
                          onChange={(e) =>
                            update(entry.key, { role: e.target.value || null })
                          }
                          className={INPUT_CLASS}
                        >
                          <option value="">(default)</option>
                          {ADVANCED_ROLES.map((role) => (
                            <option key={role} value={role}>
                              {role}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Field label="Group">
                        <input
                          value={entry.group}
                          onChange={(e) => update(entry.key, { group: e.target.value })}
                          placeholder="optional group"
                          className={INPUT_CLASS}
                        />
                      </Field>
                      <Field label="Automation ID">
                        <input
                          value={entry.automationId}
                          onChange={(e) =>
                            update(entry.key, { automationId: e.target.value })
                          }
                          placeholder="optional"
                          className={cn(INPUT_CLASS, "font-mono")}
                        />
                      </Field>
                    </div>
                    <Field label="Comment">
                      <input
                        value={entry.comment}
                        onChange={(e) => update(entry.key, { comment: e.target.value })}
                        placeholder="Author note (not injected)"
                        className={INPUT_CLASS}
                      />
                    </Field>
                    <div className="grid gap-1.5 sm:grid-cols-2">
                      <CheckField
                        label="case sensitive"
                        checked={entry.caseSensitive}
                        onChange={(checked) =>
                          update(entry.key, { caseSensitive: checked })
                        }
                      />
                      <CheckField
                        label="use regex"
                        checked={entry.useRegex}
                        onChange={(checked) => update(entry.key, { useRegex: checked })}
                      />
                      <CheckField
                        label="selective"
                        checked={entry.selective}
                        onChange={(checked) => update(entry.key, { selective: checked })}
                      />
                      <CheckField
                        label="match whole words"
                        checked={entry.matchWholeWords}
                        onChange={(checked) =>
                          update(entry.key, { matchWholeWords: checked })
                        }
                      />
                      <CheckField
                        label="exclude recursion"
                        checked={entry.excludeRecursion}
                        onChange={(checked) =>
                          update(entry.key, { excludeRecursion: checked })
                        }
                      />
                    </div>
                  </div>
                )}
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

function CheckField({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-1.5 font-mono text-[11px] text-slate-400">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      {label}
    </label>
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
