"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from "react";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Clock,
  Download,
  Ellipsis,
  Eye,
  FolderPlus,
  HardDrive,
  History,
  LayoutGrid,
  List,
  LockKeyhole,
  MoveRight,
  Pencil,
  RotateCcw,
  Search,
  ShieldCheck,
  Star,
  Trash2,
  Upload,
  UserPlus,
  Users,
  X,
} from "lucide-react";

import { formatBytes } from "@/lib/filespace/crypto";
import {
  formatRelativeTime,
  safeFileName,
} from "@/components/filespace/api";
import { useFilespace } from "@/components/filespace/use-filespace";
import { EntryPreviewModal } from "@/components/filespace/entry-preview";
import {
  CreateFolderDialog,
  ConfirmDialog,
  InviteDialog,
  RenameDialog,
  WorkspaceSettingsDialog,
} from "@/components/filespace/dialogs";
import {
  EmptyState,
  FileGlyph,
  Modal,
  ProgressBar,
  Spinner,
  dangerButtonClass,
  inputClass,
  primaryButtonClass,
  secondaryButtonClass,
} from "@/components/filespace/ui-bits";
import type {
  EntryView,
  UploadProgress,
  ViewMode,
  WorkspaceView,
} from "@/components/filespace/types";
import { cn } from "@/lib/ui";

const VIEW_MODE_KEY = "filespace:viewMode";

type SortKey = "name" | "updated" | "size" | "type";
type SortDir = "asc" | "desc";

function typeSortValue(entry: EntryView): string {
  if (entry.kind === "folder") return "0";
  return entry.meta.mime ?? entry.meta.name.split(".").pop() ?? "";
}

function applySort(
  entries: EntryView[],
  key: SortKey,
  direction: SortDir,
): EntryView[] {
  const factor = direction === "asc" ? 1 : -1;
  return [...entries].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
    let comparison = 0;
    if (key === "name") comparison = a.meta.name.localeCompare(b.meta.name);
    else if (key === "updated")
      comparison = new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime();
    else if (key === "size") comparison = a.size - b.size;
    else comparison = typeSortValue(a).localeCompare(typeSortValue(b));
    return comparison * factor;
  });
}

function buildPath(entry: EntryView, map: Map<string, EntryView>): string {
  const parts: string[] = [];
  let cursor = entry.parentId;
  let guard = 0;
  while (cursor && guard < 64) {
    guard += 1;
    const parent = map.get(cursor);
    if (!parent) break;
    parts.unshift(parent.meta.name);
    cursor = parent.parentId;
  }
  return parts.join(" / ");
}

function EntryThumbnail({
  workspace,
  entry,
}: {
  workspace: WorkspaceView;
  entry: EntryView;
}) {
  const { loadEntryBlob } = useFilespace();
  const holderRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [url, setUrl] = useState<string | null>(null);

  const isImage =
    entry.kind === "file" &&
    (entry.meta.mime ?? "").startsWith("image/") &&
    (entry.meta.size ?? 0) <= 16 * 1024 * 1024;

  useEffect(() => {
    if (!isImage || !holderRef.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((item) => item.isIntersecting)) setVisible(true);
      },
      { rootMargin: "120px" },
    );
    observer.observe(holderRef.current);
    return () => observer.disconnect();
  }, [isImage]);

  useEffect(() => {
    if (!visible || !isImage) return;
    let cancelled = false;
    let objectUrl: string | null = null;
    loadEntryBlob(workspace.id, entry)
      .then(({ blob }) => {
        if (cancelled) return;
        const viewBlob = new Blob([blob], {
          type: entry.meta.mime || "application/octet-stream",
        });
        objectUrl = URL.createObjectURL(viewBlob);
        setUrl(objectUrl);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [entry, isImage, loadEntryBlob, visible, workspace.id]);

  return (
    <div
      ref={holderRef}
      className="flex h-full w-full items-center justify-center overflow-hidden bg-surface-soft"
    >
      {url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt="" className="h-full w-full object-cover" />
      ) : (
        <FileGlyph
          kind={entry.kind}
          mime={entry.meta.mime}
          name={entry.meta.name}
          className="h-7 w-7"
        />
      )}
    </div>
  );
}

function ActivityDrawer({
  open,
  onClose,
  workspace,
}: {
  open: boolean;
  onClose: () => void;
  workspace: WorkspaceView;
}) {
  const { loadEvents } = useFilespace();
  const [events, setEvents] = useState<
    Array<{ id: string; type: string; actorName: string; message: string | null; createdAt: string }>
  >([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await Promise.resolve();
      if (cancelled) return;
      setLoading(true);
      setError(null);
      try {
        const list = await loadEvents(workspace.id);
        if (!cancelled) setEvents(list);
      } catch (loadError) {
        if (!cancelled) {
          setError(
            loadError instanceof Error ? loadError.message : "Could not load activity.",
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadEvents, workspace.id]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[70] flex justify-end bg-slate-950/50 backdrop-blur-sm">
      <button type="button" aria-label="Close activity" className="flex-1" onClick={onClose} />
      <aside className="animate-rise-in flex h-full w-full max-w-md flex-col border-l border-line-strong bg-surface shadow-2xl">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <div>
            <div className="font-display text-sm font-semibold text-white">Workspace activity</div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-500 hover:text-white"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {loading ? (
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <Spinner /> Decrypting activity…
            </div>
          ) : error ? (
            <div className="border border-danger/30 bg-danger/10 p-3 text-xs text-danger">{error}</div>
          ) : events.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-600">No activity yet.</div>
          ) : (
            <ol className="relative space-y-4 border-l border-line pl-4">
              {events.map((event) => (
                <li key={event.id} className="relative">
                  <span className="absolute -left-[21px] top-1 h-2.5 w-2.5 border border-line-strong bg-surface" />
                  <div className="text-xs text-slate-300">
                    {event.message ?? event.type.replace(/[._]/g, " ")}
                  </div>
                  <div className="mt-0.5 font-mono text-[9px] text-slate-600">
                    {event.actorName} · {formatRelativeTime(event.createdAt)}
                  </div>
                </li>
              ))}
            </ol>
          )}
        </div>
      </aside>
    </div>
  );
}

function GlobalSearchModal({
  open,
  onClose,
  workspace,
  onNavigate,
  onPreview,
}: {
  open: boolean;
  onClose: () => void;
  workspace: WorkspaceView;
  onNavigate: (parentId: string | null) => void;
  onPreview: (entry: EntryView) => void;
}) {
  const { listAllEntries } = useFilespace();
  const [entries, setEntries] = useState<EntryView[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await Promise.resolve();
      if (cancelled) return;
      setLoading(true);
      setError(null);
      try {
        const list = await listAllEntries(workspace.id);
        if (!cancelled) setEntries(list);
      } catch (loadError) {
        if (!cancelled) {
          setError(loadError instanceof Error ? loadError.message : "Could not search.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [listAllEntries, workspace.id]);

  const map = useMemo(() => new Map(entries.map((entry) => [entry.id, entry])), [entries]);
  const results = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return entries.slice(0, 40);
    return entries
      .filter((entry) => entry.meta.name.toLowerCase().includes(needle))
      .slice(0, 80);
  }, [entries, query]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Search this workspace"
      subtitle="Names are decrypted locally."
      width="max-w-2xl"
      footer={
        <button type="button" onClick={onClose} className={secondaryButtonClass}>
          Close
        </button>
      }
    >
      <div className="relative mb-3">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className={cn(inputClass, "pl-9")}
          placeholder="Search all files and folders…"
          autoFocus
        />
      </div>
      {loading ? (
        <div className="flex items-center gap-2 py-6 text-xs text-slate-500">
          <Spinner /> Building a local index from encrypted metadata…
        </div>
      ) : error ? (
        <div className="border border-danger/30 bg-danger/10 p-3 text-xs text-danger">{error}</div>
      ) : results.length === 0 ? (
        <div className="py-8 text-center text-xs text-slate-600">No matches.</div>
      ) : (
        <div className="max-h-[55vh] space-y-1 overflow-y-auto pr-0.5">
          {results.map((entry) => {
            const path = buildPath(entry, map);
            return (
              <button
                key={entry.id}
                type="button"
                onClick={() => {
                  if (entry.kind === "folder") {
                    onNavigate(entry.id);
                  } else {
                    onPreview(entry);
                  }
                  onClose();
                }}
                className="flex w-full items-center gap-3 border border-line bg-surface px-3 py-2 text-left transition hover:border-line-strong"
              >
                <FileGlyph
                  kind={entry.kind}
                  mime={entry.meta.mime}
                  name={entry.meta.name}
                  className="h-4 w-4"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs text-slate-200">{entry.meta.name}</span>
                  <span className="block truncate font-mono text-[9px] text-slate-600">
                    {path || (entry.kind === "folder" ? "folder" : "root")}
                  </span>
                </span>
                <span className="shrink-0 font-mono text-[9px] text-slate-600">
                  {entry.kind === "file" ? formatBytes(entry.size) : "folder"}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </Modal>
  );
}

export function EntryBrowser({
  workspace,
  onWorkspaceDeleted,
}: {
  workspace: WorkspaceView;
  onWorkspaceDeleted: () => void;
}) {
  const {
    listEntries,
    listAllEntries,
    uploadFiles,
    createFolder,
    updateEntryMeta,
    moveEntry,
    trashEntry,
    restoreEntry,
    purgeEntry,
    downloadEntry,
    downloadEntryClean,
    downloadZip,
    renameWorkspace,
    payload,
  } = useFilespace();

  const [parentId, setParentId] = useState<string | null>(null);
  const [ancestors, setAncestors] = useState<Array<{ id: string; name: string }>>([]);
  const [entries, setEntries] = useState<EntryView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    if (typeof window === "undefined") return "grid";
    const stored = window.localStorage.getItem(VIEW_MODE_KEY);
    return stored === "grid" || stored === "list" ? stored : "list";
  });
  const [sortKey, setSortKey] = useState<SortKey>("name");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [lastSelectedId, setLastSelectedId] = useState<string | null>(null);
  const [trashMode, setTrashMode] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    entry: EntryView;
  } | null>(null);
  const [preview, setPreview] = useState<EntryView | null>(null);
  const [renameTarget, setRenameTarget] = useState<EntryView | null>(null);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [workspaceRenameOpen, setWorkspaceRenameOpen] = useState(false);
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const [confirmTrashOpen, setConfirmTrashOpen] = useState(false);
  const [confirmEmptyTrashOpen, setConfirmEmptyTrashOpen] = useState(false);
  const [purgeAllTrash, setPurgeAllTrash] = useState(false);
  const [moveTarget, setMoveTarget] = useState<EntryView | null>(null);
  const [moveFolders, setMoveFolders] = useState<EntryView[]>([]);
  const [moveLoading, setMoveLoading] = useState(false);
  const [uploadQueue, setUploadQueue] = useState<UploadProgress[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const dragDepthRef = useRef(0);
  const workspaceMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    window.localStorage.setItem(VIEW_MODE_KEY, viewMode);
  }, [viewMode]);

  const reload = useCallback(async () => {
    await Promise.resolve();
    setLoading(true);
    setError(null);
    try {
      const data = await listEntries(workspace.id, parentId, trashMode);
      setEntries(data.entries);
      setAncestors(data.ancestors);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Could not load this folder.");
    } finally {
      setLoading(false);
    }
  }, [listEntries, parentId, trashMode, workspace.id]);

  useEffect(() => {
    void Promise.resolve().then(() => reload());
  }, [reload]);

  const sorted = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = needle
      ? entries.filter((entry) => entry.meta.name.toLowerCase().includes(needle))
      : entries;
    return applySort(filtered, sortKey, sortDir);
  }, [entries, query, sortDir, sortKey]);

  const selectedEntries = useMemo(
    () => entries.filter((entry) => selectedIds.has(entry.id)),
    [entries, selectedIds],
  );

  const totalSize = useMemo(
    () => entries.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.size : 0), 0),
    [entries],
  );

  const toggleSelection = useCallback((entry: EntryView) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(entry.id)) next.delete(entry.id);
      else next.add(entry.id);
      return next;
    });
    setLastSelectedId(entry.id);
  }, []);

  const extendSelection = useCallback(
    (entry: EntryView) => {
      setSelectedIds((current) => {
        const anchor = lastSelectedId ?? entry.id;
        const from = sorted.findIndex((item) => item.id === anchor);
        const to = sorted.findIndex((item) => item.id === entry.id);
        if (from < 0 || to < 0) return new Set([entry.id]);
        const [start, end] = from < to ? [from, to] : [to, from];
        const next = new Set(current);
        for (let index = start; index <= end; index += 1) next.add(sorted[index].id);
        return next;
      });
      setLastSelectedId(entry.id);
    },
    [lastSelectedId, sorted],
  );

  const openEntry = useCallback((entry: EntryView) => {
    if (entry.kind === "folder") {
      setParentId(entry.id);
      setSelectedIds(new Set());
      setContextMenu(null);
      return;
    }
    setPreview(entry);
    setContextMenu(null);
  }, []);

  const activateEntry = useCallback(
    (
      event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; preventDefault: () => void },
      entry: EntryView,
    ) => {
      if (event.shiftKey) {
        event.preventDefault();
        extendSelection(entry);
        return;
      }
      if (event.metaKey || event.ctrlKey) {
        event.preventDefault();
        toggleSelection(entry);
        return;
      }
      openEntry(entry);
    },
    [extendSelection, openEntry, toggleSelection],
  );

  const startUpload = useCallback(
    async (files: File[], targetParentId: string | null) => {
      if (files.length === 0 || uploading) return;
      const controller = new AbortController();
      abortRef.current = controller;
      setUploading(true);
      setUploadError(null);
      setUploadQueue([]);
      try {
        const result = await uploadFiles(workspace.id, targetParentId, files, {
          signal: controller.signal,
          onProgress: (progress) => {
            setUploadQueue((current) => {
              const next = [...current];
              const index = next.findIndex((item) => item.entryId === progress.entryId);
              if (index >= 0) next[index] = progress;
              else next.push(progress);
              return next;
            });
          },
        });
        if (result.failed.length > 0) {
          setUploadError(
            result.failed
              .map((failure) => `${failure.name}: ${failure.error}`)
              .join(" · "),
          );
        }
        if (result.uploaded.length > 0) {
          await reload();
          window.setTimeout(() => setUploadQueue([]), 3500);
        }
      } catch (uploadFailure) {
        if (!controller.signal.aborted) {
          setUploadError(
            uploadFailure instanceof Error ? uploadFailure.message : "Upload failed.",
          );
        } else {
          setUploadQueue([]);
        }
      } finally {
        setUploading(false);
        abortRef.current = null;
      }
    },
    [reload, uploadFiles, uploading, workspace.id],
  );

  // ── Keyboard shortcuts ──────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setGlobalSearchOpen(true);
        return;
      }
      if (typing) return;

      if (event.key === "Escape") {
        setContextMenu(null);
        setSelectedIds(new Set());
        return;
      }
      if (event.key === "/") {
        event.preventDefault();
        setGlobalSearchOpen(true);
        return;
      }
      if (event.key.toLowerCase() === "u") {
        event.preventDefault();
        fileInputRef.current?.click();
        return;
      }
      if (event.key.toLowerCase() === "n") {
        event.preventDefault();
        setNewFolderOpen(true);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
        event.preventDefault();
        setSelectedIds(new Set(sorted.map((entry) => entry.id)));
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        if (selectedEntries.length === 0) return;
        event.preventDefault();
        if (trashMode) {
          setPurgeAllTrash(false);
          setConfirmEmptyTrashOpen(true);
        } else {
          setConfirmTrashOpen(true);
        }
        return;
      }
      if (event.key === "F2" && selectedEntries.length === 1) {
        event.preventDefault();
        setRenameTarget(selectedEntries[0]);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedEntries, sorted, trashMode]);

  // ── Drag & drop ─────────────────────────────────────────────────────────
  const INTERNAL_TYPE = "application/x-filespace-entries";

  const isInternalDrag = (dataTransfer: DataTransfer) =>
    dataTransfer.types.includes(INTERNAL_TYPE) ||
    dataTransfer.types.includes("application/x-filespace-entry");

  const readDraggedIds = (dataTransfer: DataTransfer): string[] => {
    const raw = dataTransfer.getData(INTERNAL_TYPE);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed.filter((value): value is string => typeof value === "string");
        }
      } catch {
        // Fall through to the legacy single-id field.
      }
    }
    const legacy = dataTransfer.getData("application/x-filespace-entry");
    return legacy ? [legacy] : [];
  };

  const beginDrag = (event: DragEvent, entry: EntryView) => {
    if (trashMode) {
      event.preventDefault();
      return;
    }
    const candidates =
      selectedIds.has(entry.id) && selectedIds.size > 0
        ? Array.from(selectedIds).filter((id) => entries.some((item) => item.id === id))
        : [entry.id];
    const ids = candidates.length > 0 ? candidates : [entry.id];
    event.dataTransfer.setData("application/x-filespace-entry", entry.id);
    event.dataTransfer.setData(INTERNAL_TYPE, JSON.stringify(ids));
    event.dataTransfer.setData("text/plain", entry.meta.name);
    event.dataTransfer.effectAllowed = "move";
  };

  const moveDraggedTo = async (targetParentId: string | null, dataTransfer: DataTransfer) => {
    const files = Array.from(dataTransfer.files ?? []);
    if (files.length > 0) {
      await startUpload(files, targetParentId);
      return;
    }
    if (trashMode) return;

    const ids = readDraggedIds(dataTransfer);
    const targets = entries.filter(
      (entry) => ids.includes(entry.id) && entry.id !== targetParentId,
    );
    if (targets.length === 0) return;

    const failures: string[] = [];
    for (const entry of targets) {
      try {
        await moveEntry(workspace.id, entry, targetParentId);
      } catch (moveError) {
        failures.push(
          `${entry.meta.name}: ${
            moveError instanceof Error ? moveError.message : "could not move"
          }`,
        );
      }
    }
    setSelectedIds(new Set());
    setLastSelectedId(null);
    await reload();
    if (failures.length > 0) setError(failures.join(" · "));
  };

  const onDragEnter = (event: DragEvent) => {
    event.preventDefault();
    dragDepthRef.current += 1;
    const dataTransfer = event.dataTransfer;
    if (isInternalDrag(dataTransfer) || dataTransfer.types.includes("Files")) {
      setDragging(true);
    }
  };
  const onDragLeave = (event: DragEvent) => {
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragging(false);
      setDragOverId(null);
    }
  };
  const onDragOver = (event: DragEvent) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = isInternalDrag(event.dataTransfer) ? "move" : "copy";
  };
  const onDrop = async (event: DragEvent) => {
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    setDragOverId(null);
    await moveDraggedTo(parentId, event.dataTransfer);
  };
  const onDragEnd = () => {
    dragDepthRef.current = 0;
    setDragging(false);
    setDragOverId(null);
  };

  const folderDropProps = (entry: EntryView) => {
    if (entry.kind !== "folder" || trashMode) return {};
    return {
      onDragOver: (event: DragEvent) => {
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = isInternalDrag(event.dataTransfer) ? "move" : "copy";
        setDragOverId(entry.id);
      },
      onDragLeave: (event: DragEvent) => {
        const next = event.relatedTarget as Node | null;
        if (next && event.currentTarget.contains(next)) return;
        setDragOverId((current) => (current === entry.id ? null : current));
      },
      onDrop: (event: DragEvent) => {
        event.preventDefault();
        event.stopPropagation();
        dragDepthRef.current = 0;
        setDragging(false);
        setDragOverId(null);
        void moveDraggedTo(entry.id, event.dataTransfer);
      },
    };
  };

  const crumbDropProps = (targetId: string | null) => {
    if (trashMode) return {};
    return {
      onDragOver: (event: DragEvent) => {
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = isInternalDrag(event.dataTransfer) ? "move" : "copy";
      },
      onDrop: (event: DragEvent) => {
        event.preventDefault();
        event.stopPropagation();
        dragDepthRef.current = 0;
        setDragging(false);
        setDragOverId(null);
        // eslint-disable-next-line react-hooks/refs -- runs from a drop event, not during render
        void moveDraggedTo(targetId, event.dataTransfer);
      },
    };
  };

  const openMoveDialog = async (entry: EntryView) => {
    setMoveTarget(entry);
    setMoveLoading(true);
    setContextMenu(null);
    try {
      const all = await listAllEntries(workspace.id);
      const folders = all.filter((item) => item.kind === "folder" && item.id !== entry.id);
      setMoveFolders(folders);
    } catch {
      setMoveFolders([]);
    } finally {
      setMoveLoading(false);
    }
  };

  const runSelectionAction = async (
    action: (entry: EntryView) => Promise<void>,
  ): Promise<void> => {
    const failures: string[] = [];
    for (const entry of selectedEntries) {
      try {
        await action(entry);
      } catch (actionError) {
        failures.push(
          `${entry.meta.name}: ${
            actionError instanceof Error ? actionError.message : "failed"
          }`,
        );
      }
    }
    setSelectedIds(new Set());
    await reload();
    if (failures.length > 0) setError(failures.join(" · "));
  };

  const doTrash = () =>
    runSelectionAction((entry) => trashEntry(workspace.id, entry));

  const doRestore = () =>
    runSelectionAction((entry) => restoreEntry(workspace.id, entry));

  const doPurge = async () => {
    for (const entry of selectedEntries) {
      await purgeEntry(workspace.id, entry).catch(() => undefined);
    }
    setSelectedIds(new Set());
    await reload();
  };

  const doEmptyTrash = async () => {
    for (const entry of entries) {
      await purgeEntry(workspace.id, entry).catch(() => undefined);
    }
    setSelectedIds(new Set());
    await reload();
  };

  const doDownloadSelection = async () => {
    if (selectedEntries.length === 0) return;
    setBusyAction("download");
    try {
      const name =
        selectedEntries.length === 1
          ? `${selectedEntries[0].meta.name.replace(/[\\/:*?"<>|]/g, "_")}.zip`
          : `${workspace.metadata.name}-selection.zip`;
      await downloadZip(workspace.id, selectedEntries, name);
    } catch (downloadError) {
      setError(downloadError instanceof Error ? downloadError.message : "Download failed.");
    } finally {
      setBusyAction(null);
    }
  };

  const isOwner =
    workspace.role === "owner" || workspace.creator.id === payload?.user.id;

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const sortOptions: Array<{ value: SortKey; label: string }> = [
    { value: "name", label: "Name" },
    { value: "updated", label: "Modified" },
    { value: "size", label: "Size" },
    { value: "type", label: "Type" },
  ];

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onDragEnter={onDragEnter}
      onDragLeave={onDragLeave}
      onDragOver={onDragOver}
      onDrop={(event) => void onDrop(event)}
      onDragEnd={onDragEnd}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          void startUpload(files, parentId);
        }}
      />

      {/* ── Workspace header ───────────────────────────────────────────── */}
      <div className="border-b border-line bg-surface/70 px-4 py-4 md:px-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span
                className="h-2.5 w-2.5"
                style={{ background: workspace.accent }}
                aria-hidden
              />
              <h1 className="truncate font-display text-xl font-semibold text-white md:text-2xl">
                {workspace.metadata.name}
              </h1>
              <span
                className="inline-flex items-center gap-1 border border-accent/30 bg-accent/5 px-1.5 py-0.5 font-mono text-[8px] uppercase tracking-[0.16em] text-accent"
                title="All file names and bytes are encrypted in the browser"
              >
                <ShieldCheck className="h-2.5 w-2.5" /> E2EE
              </span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500">
              {workspace.metadata.description ? (
                <span className="max-w-lg truncate">{workspace.metadata.description}</span>
              ) : null}
              <span className="inline-flex items-center gap-1">
                <Users className="h-3 w-3" />
                {workspace.memberCount} member{workspace.memberCount === 1 ? "" : "s"}
              </span>
              <span className="inline-flex items-center gap-1">
                <HardDrive className="h-3 w-3" />
                {formatBytes(workspace.bytes)}
                {payload?.limits?.maxWorkspaceBytes
                  ? ` / ${formatBytes(payload.limits.maxWorkspaceBytes)}`
                  : ""}{" "}
                encrypted
              </span>
              <span className="inline-flex items-center gap-1">
                <LockKeyhole className="h-3 w-3" />
                key in this tab
              </span>            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
              <input
                ref={searchRef}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                className="h-8 w-40 border border-line bg-surface pl-8 pr-2 text-xs text-slate-200 placeholder:text-slate-600 focus:border-accent/50 focus:outline-none sm:w-52"
                placeholder="Filter this folder…"
              />
            </div>
            <select
              value={sortKey}
              onChange={(event) => setSortKey(event.target.value as SortKey)}
              className="h-8 border border-line bg-surface px-2 font-mono text-[10px] text-slate-400 focus:border-accent/50 focus:outline-none"
              title="Sort by"
            >
              {sortOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => setSortDir((current) => (current === "asc" ? "desc" : "asc"))}
              className="h-8 border border-line bg-surface px-2 font-mono text-[10px] text-slate-400 hover:text-white"
              title="Toggle sort direction"
            >
              {sortDir === "asc" ? "↑" : "↓"}
            </button>
            <div className="flex h-8 border border-line bg-surface">
              <button
                type="button"
                onClick={() => setViewMode("grid")}
                className={cn(
                  "px-2 text-slate-500 transition hover:text-white",
                  viewMode === "grid" && "bg-surface-raised text-accent",
                )}
                title="Grid view"
              >
                <LayoutGrid className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setViewMode("list")}
                className={cn(
                  "border-l border-line px-2 text-slate-500 transition hover:text-white",
                  viewMode === "list" && "bg-surface-raised text-accent",
                )}
                title="List view"
              >
                <List className="h-3.5 w-3.5" />
              </button>
            </div>
            <button
              type="button"
              onClick={() => setNewFolderOpen(true)}
              className={secondaryButtonClass}
              title="New folder (N)"
              disabled={trashMode}
            >
              <FolderPlus className="h-3.5 w-3.5" /> New folder
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className={primaryButtonClass}
              disabled={trashMode || uploading}
              title="Upload files (U)"
            >
              {uploading ? <Spinner /> : <Upload className="h-3.5 w-3.5" />}
              {uploading ? "Encrypting…" : "Upload"}
            </button>
            <div className="relative" ref={workspaceMenuRef}>
              <button
                type="button"
                onClick={() => setWorkspaceMenuOpen((value) => !value)}
                className="inline-flex h-8 items-center border border-line bg-surface px-2 text-slate-400 hover:text-white"
                aria-label="Workspace menu"
              >
                <Ellipsis className="h-4 w-4" />
              </button>
              {workspaceMenuOpen ? (
                <>
                  <button
                    type="button"
                    aria-label="Close menu"
                    className="fixed inset-0 z-30 cursor-default"
                    onClick={() => setWorkspaceMenuOpen(false)}
                  />
                  <div className="animate-menu-in absolute right-0 top-9 z-40 w-56 border border-line-strong bg-surface py-1 shadow-2xl shadow-black/50">
                    {[
                      ...(isOwner
                        ? [
                            {
                              label: "Invite someone",
                              icon: <UserPlus className="h-3.5 w-3.5" />,
                              action: () => setInviteOpen(true),
                            },
                          ]
                        : []),
                      {
                        label: "Workspace access",
                        icon: <Users className="h-3.5 w-3.5" />,
                        action: () => setSettingsOpen(true),
                      },
                      {
                        label: "Activity log",
                        icon: <Clock className="h-3.5 w-3.5" />,
                        action: () => setActivityOpen(true),
                      },
                      {
                        label: "Rename workspace",
                        icon: <Pencil className="h-3.5 w-3.5" />,
                        action: () => setWorkspaceRenameOpen(true),
                      },
                      {
                        label: trashMode ? "Back to files" : "Open trash",
                        icon: trashMode ? <ArrowLeft className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />,
                        action: () => {
                          setTrashMode((value) => !value);
                          setParentId(null);
                          setSelectedIds(new Set());
                        },
                      },
                    ].map((item) => (
                      <button
                        key={item.label}
                        type="button"
                        onClick={() => {
                          setWorkspaceMenuOpen(false);
                          item.action();
                        }}
                        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-300 hover:bg-surface-soft hover:text-white"
                      >
                        {item.icon}
                        {item.label}
                      </button>
                    ))}
                    <div className="my-1 border-t border-line" />
                    <button
                      type="button"
                      onClick={() => {
                        setWorkspaceMenuOpen(false);
                        setGlobalSearchOpen(true);
                      }}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-300 hover:bg-surface-soft hover:text-white"
                    >
                      <Search className="h-3.5 w-3.5" /> Search everything
                    </button>
                  </div>
                </>
              ) : null}
            </div>
          </div>
        </div>

        {/* ── Breadcrumbs ───────────────────────────────────────────────── */}
        <div className="mt-4 flex flex-wrap items-center gap-1 font-mono text-[10px] text-slate-500">
          <button
            type="button"
            onClick={() => {
              setParentId(null);
              setSelectedIds(new Set());
            }}
            {...crumbDropProps(null)}
            className={cn(
              "border border-line bg-surface px-2 py-1 hover:text-white",
              parentId === null && !trashMode && "text-slate-200",
            )}
          >
            {workspace.metadata.name}
          </button>
          {!trashMode
            ? ancestors.map((ancestor) => (
                <span key={ancestor.id} className="flex items-center gap-1">
                  <ChevronRight className="h-3 w-3 text-slate-700" />
                  <button
                    type="button"
                    onClick={() => {
                      setParentId(ancestor.id);
                      setSelectedIds(new Set());
                    }}
                    {...crumbDropProps(ancestor.id)}
                    className="border border-line bg-surface px-2 py-1 hover:text-white"
                  >
                    {ancestor.name}
                  </button>
                </span>
              ))
            : (
              <span className="flex items-center gap-1">
                <ChevronRight className="h-3 w-3 text-slate-700" />
                <span className="border border-danger/30 bg-danger/10 px-2 py-1 text-danger">
                  Trash
                </span>
              </span>
            )}
          {!trashMode && ancestors.length > 0 ? (
            <span className="ml-1 text-slate-700">·</span>
          ) : null}
        </div>
      </div>

      {/* ── Selection bar ─────────────────────────────────────────────── */}
      {selectedIds.size > 0 ? (
        <div className="animate-chip-in flex flex-wrap items-center justify-between gap-2 border-b border-accent/20 bg-accent/5 px-4 py-2 md:px-6">
          <div className="flex items-center gap-3">
            <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-accent">
              {selectedIds.size} selected
            </span>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="font-mono text-[10px] text-slate-500 hover:text-white"
            >
              clear
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!trashMode ? (
              <>
                {selectedEntries.length === 1 && selectedEntries[0].kind === "file" ? (
                  <>
                    <button
                      type="button"
                      onClick={() => void downloadEntry(workspace.id, selectedEntries[0])}
                      className={secondaryButtonClass}
                    >
                      <Download className="h-3.5 w-3.5" /> Download
                    </button>
                    <button
                      type="button"
                      onClick={() => void downloadEntryClean(workspace.id, selectedEntries[0])}
                      className={secondaryButtonClass}
                      title="Remove embedded metadata where the format allows it"
                    >
                      <ShieldCheck className="h-3.5 w-3.5" /> Clean
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => void doDownloadSelection()}
                    disabled={busyAction === "download"}
                    className={secondaryButtonClass}
                  >
                    {busyAction === "download" ? <Spinner /> : <Download className="h-3.5 w-3.5" />}
                    Download zip
                  </button>
                )}
                <button
                  type="button"
                  onClick={async () => {
                    for (const entry of selectedEntries) {
                      await updateEntryMeta(workspace.id, entry, {
                        starred: !(entry.meta.starred === true),
                      });
                    }
                    await reload();
                    setSelectedIds(new Set());
                  }}
                  className={secondaryButtonClass}
                >
                  <Star className="h-3.5 w-3.5" /> Toggle star
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmTrashOpen(true)}
                  className={dangerButtonClass}
                >
                  <Trash2 className="h-3.5 w-3.5" /> Trash
                </button>
              </>
            ) : (
              <>
                <button type="button" onClick={() => void doRestore()} className={secondaryButtonClass}>
                  <RotateCcw className="h-3.5 w-3.5" /> Restore
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPurgeAllTrash(false);
                    setConfirmEmptyTrashOpen(true);
                  }}
                  className={dangerButtonClass}
                >
                  <Trash2 className="h-3.5 w-3.5" /> Delete forever
                </button>
              </>
            )}
          </div>
        </div>
      ) : null}

      {/* ── Entry area ────────────────────────────────────────────────── */}
      <div
        className="relative min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-6"
        onClick={(event) => {
          if (event.target === event.currentTarget) setSelectedIds(new Set());
        }}
      >
        {error ? (
          <div className="mb-3 flex items-start justify-between gap-3 border border-danger/30 bg-danger/10 p-3 text-xs text-danger">
            <span>{error}</span>
            <button type="button" onClick={() => setError(null)} className="text-danger/70 hover:text-danger">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}
        {uploadError ? (
          <div className="mb-3 border border-warn/30 bg-warn/10 p-3 text-xs text-warn">
            {uploadError}
          </div>
        ) : null}

        {loading ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {Array.from({ length: 10 }).map((_, index) => (
              <div key={index} className="h-36 animate-pulse border border-line bg-surface" />
            ))}
          </div>
        ) : sorted.length === 0 ? (
          <EmptyState
            icon={trashMode ? <Trash2 className="h-8 w-8" /> : <Upload className="h-8 w-8" />}
            title={
              query
                ? "No matches in this folder"
                : trashMode
                  ? "Trash is empty"
                  : "This folder is empty"
            }
            description={
              trashMode
                ? "Deleted items stay recoverable until you purge them."
                : "Drop files here or use Upload."
            }
            action={
              trashMode ? undefined : (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className={primaryButtonClass}
                  >
                    <Upload className="h-3.5 w-3.5" /> Choose files
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewFolderOpen(true)}
                    className={secondaryButtonClass}
                  >
                    <FolderPlus className="h-3.5 w-3.5" /> New folder
                  </button>
                </div>
              )
            }
          />
        ) : viewMode === "grid" ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {sorted.map((entry) => {
              const selected = selectedIds.has(entry.id);
              return (
                <div
                  key={entry.id}
                  draggable={!trashMode}
                  onDragStart={(event) => beginDrag(event, entry)}
                  onDragEnd={onDragEnd}
                  {...folderDropProps(entry)}
                  onClick={(event) => activateEntry(event, entry)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setContextMenu({ x: event.clientX, y: event.clientY, entry });
                  }}
                  className={cn(
                    "group relative flex cursor-pointer flex-col border bg-surface transition",
                    selected
                      ? "border-accent/60 shadow-[0_0_0_1px_rgba(45,212,191,0.2)]"
                      : "border-line hover:border-line-strong hover:bg-surface-soft",
                    dragOverId === entry.id && !selected && "border-accent bg-accent/10",
                  )}
                >
                  <div className="relative h-24 border-b border-line">
                    <EntryThumbnail workspace={workspace} entry={entry} />
                    <div className="absolute left-1.5 top-1.5 flex items-center gap-1">
                      <input
                        type="checkbox"
                        checked={selected}
                        onChange={() => toggleSelection(entry)}
                        onClick={(event) => event.stopPropagation()}
                        className="h-3.5 w-3.5 accent-teal-400"
                        aria-label={`Select ${entry.meta.name}`}
                      />
                      {entry.meta.starred ? (
                        <Star className="h-3 w-3 fill-warn text-warn" />
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        setContextMenu({ x: event.clientX, y: event.clientY, entry });
                      }}
                      className="absolute right-1.5 top-1.5 border border-line bg-surface/90 p-1 text-slate-500 opacity-0 transition group-hover:opacity-100 hover:text-white"
                      aria-label="Entry actions"
                    >
                      <Ellipsis className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="flex min-h-0 flex-1 flex-col justify-between p-2.5">
                    <div className="line-clamp-2 break-words text-xs leading-snug text-slate-200">
                      {entry.meta.name}
                    </div>
                    <div className="mt-2 flex items-center justify-between font-mono text-[9px] text-slate-600">
                      <span>{entry.kind === "folder" ? "folder" : formatBytes(entry.size)}</span>
                      <span>{formatRelativeTime(entry.updatedAt)}</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="border border-line">
            <div className="hidden grid-cols-[minmax(0,1fr)_90px_110px_110px_40px] gap-2 border-b border-line bg-surface-soft px-3 py-2 font-mono text-[9px] uppercase tracking-[0.16em] text-slate-600 sm:grid">
              <span>Name</span>
              <span>Size</span>
              <span>Modified</span>
              <span>Type</span>
              <span />
            </div>
            {sorted.map((entry) => {
              const selected = selectedIds.has(entry.id);
              return (
                <div
                  key={entry.id}
                  draggable={!trashMode}
                  onDragStart={(event) => beginDrag(event, entry)}
                  onDragEnd={onDragEnd}
                  {...folderDropProps(entry)}
                  onClick={(event) => activateEntry(event, entry)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setContextMenu({ x: event.clientX, y: event.clientY, entry });
                  }}
                  className={cn(
                    "group grid cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-2 border-b border-line px-3 py-2 text-xs transition last:border-b-0 sm:grid-cols-[minmax(0,1fr)_90px_110px_110px_40px]",
                    selected
                      ? "bg-accent/5"
                      : dragOverId === entry.id
                        ? "bg-accent/10"
                        : "bg-surface hover:bg-surface-soft",
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={() => toggleSelection(entry)}
                      onClick={(event) => event.stopPropagation()}
                      className="h-3.5 w-3.5 shrink-0 accent-teal-400"
                      aria-label={`Select ${entry.meta.name}`}
                    />
                    <FileGlyph
                      kind={entry.kind}
                      mime={entry.meta.mime}
                      name={entry.meta.name}
                      className="h-4 w-4 shrink-0"
                    />
                    <span className="truncate text-slate-200">{entry.meta.name}</span>
                    {entry.meta.starred ? <Star className="h-3 w-3 shrink-0 fill-warn text-warn" /> : null}
                  </div>
                  <span className="hidden font-mono text-[9px] text-slate-600 sm:block">
                    {entry.kind === "folder" ? "—" : formatBytes(entry.size)}
                  </span>
                  <span className="hidden font-mono text-[9px] text-slate-600 sm:block">
                    {formatRelativeTime(entry.updatedAt)}
                  </span>
                  <span className="hidden truncate font-mono text-[9px] text-slate-600 sm:block">
                    {entry.kind === "folder" ? "folder" : entry.meta.mime ?? "file"}
                  </span>
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      setContextMenu({ x: event.clientX, y: event.clientY, entry });
                    }}
                    className="justify-self-end p-1 text-slate-600 opacity-0 transition group-hover:opacity-100 hover:text-white"
                    aria-label="Entry actions"
                  >
                    <Ellipsis className="h-4 w-4" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {trashMode && entries.length > 0 ? (
          <div className="mt-4 flex justify-end">
            <button
              type="button"
              onClick={() => {
                setPurgeAllTrash(true);
                setConfirmEmptyTrashOpen(true);
              }}
              className={dangerButtonClass}
            >
              <Trash2 className="h-3.5 w-3.5" /> Empty trash
            </button>
          </div>
        ) : null}

        <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 font-mono text-[9px] uppercase tracking-[0.14em] text-slate-700">
          <span>
            {entries.length} item{entries.length === 1 ? "" : "s"} · {formatBytes(totalSize)}
          </span>
          <span className="inline-flex items-center gap-1 text-accent/60">
            <ShieldCheck className="h-3 w-3" /> server-blind
          </span>
        </div>
      </div>

      {/* Floating drop overlay */}
      {dragging ? (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-background/70 backdrop-blur-[1px]">
          <div className="animate-drop-glow border-2 border-dashed border-accent/60 bg-surface/90 px-10 py-8 text-center">
            <Upload className="mx-auto h-8 w-8 text-accent" />
            <div className="mt-3 font-display text-lg font-semibold text-white">Drop to upload</div>
            <div className="mt-1 font-mono text-[10px] text-slate-500">
              into {ancestors.length > 0 ? ancestors[ancestors.length - 1].name : workspace.metadata.name}
            </div>
          </div>
        </div>
      ) : null}

      {/* Upload queue */}
      {uploadQueue.length > 0 ? (
        <div className="fixed bottom-4 right-4 z-[60] w-80 border border-line-strong bg-surface shadow-2xl shadow-black/50">
          <div className="flex items-center justify-between border-b border-line px-3 py-2">
            <div className="font-mono text-[9px] uppercase tracking-[0.16em] text-slate-500">
              {uploading ? "Encrypting & uploading" : "Upload queue"}
            </div>
            {uploading ? (
              <button
                type="button"
                onClick={() => abortRef.current?.abort()}
                className="font-mono text-[9px] text-danger/80 hover:text-danger"
              >
                cancel
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setUploadQueue([])}
                className="text-slate-500 hover:text-white"
                aria-label="Clear upload queue"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <div className="max-h-64 space-y-2 overflow-y-auto p-3">
            {uploadQueue.map((item) => (
              <div key={item.entryId} className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-[10px] text-slate-300">{item.name}</span>
                  <span
                    className={cn(
                      "shrink-0 font-mono text-[9px]",
                      item.phase === "error"
                        ? "text-danger"
                        : item.phase === "done"
                          ? "text-ok"
                          : "text-slate-600",
                    )}
                  >
                    {item.phase === "done"
                      ? "done"
                      : item.phase === "error"
                        ? "failed"
                        : item.phase === "encrypting"
                          ? "encrypting"
                          : "uploading"}
                  </span>
                </div>
                <ProgressBar
                  value={item.processed}
                  total={item.total || 1}
                  accent={
                    item.phase === "error"
                      ? "var(--danger)"
                      : item.phase === "done"
                        ? "var(--ok)"
                        : workspace.accent
                  }
                />
                {item.error ? (
                  <div className="truncate font-mono text-[9px] text-danger/80">{item.error}</div>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* Context menu */}
      {contextMenu ? (
        <>
          <button
            type="button"
            aria-label="Close context menu"
            className="fixed inset-0 z-[65] cursor-default"
            onClick={() => setContextMenu(null)}
          />
          <div
            className="animate-menu-in fixed z-[66] w-48 border border-line-strong bg-surface py-1 shadow-2xl shadow-black/60"
            style={{
              left: Math.min(contextMenu.x, window.innerWidth - 210),
              top: Math.min(contextMenu.y, window.innerHeight - 260),
            }}
          >
            {!trashMode && contextMenu.entry.kind === "folder" ? (
              <button
                type="button"
                onClick={() => openEntry(contextMenu.entry)}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-300 hover:bg-surface-soft hover:text-white"
              >
                <Eye className="h-3.5 w-3.5" /> Open folder
              </button>
            ) : null}
            {!trashMode && contextMenu.entry.kind === "file" ? (
              <button
                type="button"
                onClick={() => openEntry(contextMenu.entry)}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-300 hover:bg-surface-soft hover:text-white"
              >
                <Eye className="h-3.5 w-3.5" /> Preview
              </button>
            ) : null}
            {!trashMode && contextMenu.entry.kind === "file" ? (
              <button
                type="button"
                onClick={() => {
                  setContextMenu(null);
                  void downloadEntry(workspace.id, contextMenu.entry);
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-300 hover:bg-surface-soft hover:text-white"
              >
                <Download className="h-3.5 w-3.5" /> Download
              </button>
            ) : null}
            {!trashMode && contextMenu.entry.kind === "file" ? (
              <button
                type="button"
                onClick={() => {
                  setContextMenu(null);
                  void downloadEntryClean(workspace.id, contextMenu.entry);
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-300 hover:bg-surface-soft hover:text-white"
              >
                <ShieldCheck className="h-3.5 w-3.5" /> Download clean
              </button>
            ) : null}
            {!trashMode ? (
              <button
                type="button"
                onClick={() => {
                  toggleSelection(contextMenu.entry);
                  setContextMenu(null);
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-300 hover:bg-surface-soft hover:text-white"
              >
                <Check className="h-3.5 w-3.5" />
                {selectedIds.has(contextMenu.entry.id) ? "Deselect" : "Select"}
              </button>
            ) : null}
            {!trashMode && contextMenu.entry.kind === "folder" ? (
              <button
                type="button"
                onClick={() => {
                  const folder = contextMenu.entry;
                  setContextMenu(null);
                  void downloadZip(
                    workspace.id,
                    [folder],
                    `${safeFileName(folder.meta.name)}.zip`,
                  );
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-300 hover:bg-surface-soft hover:text-white"
              >
                <Download className="h-3.5 w-3.5" /> Download as zip
              </button>
            ) : null}
            {!trashMode ? (
              <>
                <button
                  type="button"
                  onClick={async () => {
                    setContextMenu(null);
                    await updateEntryMeta(workspace.id, contextMenu.entry, {
                      starred: !(contextMenu.entry.meta.starred === true),
                    });
                    await reload();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-300 hover:bg-surface-soft hover:text-white"
                >
                  <Star className="h-3.5 w-3.5" />
                  {contextMenu.entry.meta.starred ? "Remove star" : "Star"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setRenameTarget(contextMenu.entry);
                    setContextMenu(null);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-300 hover:bg-surface-soft hover:text-white"
                >
                  <Pencil className="h-3.5 w-3.5" /> Rename
                </button>
                <button
                  type="button"
                  onClick={() => void openMoveDialog(contextMenu.entry)}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-300 hover:bg-surface-soft hover:text-white"
                >
                  <MoveRight className="h-3.5 w-3.5" /> Move to…
                </button>
                {contextMenu.entry.kind === "file" ? (
                  <button
                    type="button"
                    onClick={() => {
                      setPreview(contextMenu.entry);
                      setContextMenu(null);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-300 hover:bg-surface-soft hover:text-white"
                  >
                    <History className="h-3.5 w-3.5" /> Versions
                  </button>
                ) : null}
                <div className="my-1 border-t border-line" />
                <button
                  type="button"
                  onClick={async () => {
                    setContextMenu(null);
                    await trashEntry(workspace.id, contextMenu.entry);
                    await reload();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-danger hover:bg-danger/10"
                >
                  <Trash2 className="h-3.5 w-3.5" /> Move to trash
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={async () => {
                    setContextMenu(null);
                    await restoreEntry(workspace.id, contextMenu.entry);
                    await reload();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-300 hover:bg-surface-soft hover:text-white"
                >
                  <RotateCcw className="h-3.5 w-3.5" /> Restore
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    setContextMenu(null);
                    await purgeEntry(workspace.id, contextMenu.entry);
                    await reload();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-danger hover:bg-danger/10"
                >
                  <Trash2 className="h-3.5 w-3.5" /> Delete forever
                </button>
              </>
            )}
          </div>
        </>
      ) : null}

      {/* Dialogs */}
      {newFolderOpen ? (
        <CreateFolderDialog
          open
          onClose={() => setNewFolderOpen(false)}
          onSubmit={async (name) => {
            await createFolder(workspace.id, parentId, name);
            await reload();
          }}
        />
      ) : null}

      {renameTarget ? (
        <RenameDialog
          open
          title={renameTarget.kind === "folder" ? "Rename folder" : "Rename file"}
          initial={renameTarget.meta.name}
          onClose={() => setRenameTarget(null)}
          onSubmit={async (name) => {
            if (!name) throw new Error("The name cannot be empty.");
            await updateEntryMeta(workspace.id, renameTarget, { name });
            await reload();
            if (preview?.id === renameTarget.id) {
              setPreview({ ...preview, meta: { ...preview.meta, name } });
            }
          }}
        />
      ) : null}

      {workspaceRenameOpen ? (
        <RenameDialog
          open
          title="Rename workspace"
          initial={workspace.metadata.name}
          label="Workspace name"
          onClose={() => setWorkspaceRenameOpen(false)}
          onSubmit={async (name) => {
            await renameWorkspace(workspace.id, name);
          }}
        />
      ) : null}

      {inviteOpen ? (
        <InviteDialog open onClose={() => setInviteOpen(false)} workspace={workspace} />
      ) : null}

      {settingsOpen ? (
        <WorkspaceSettingsDialog
          open
          onClose={() => setSettingsOpen(false)}
          workspace={workspace}
          onDeleted={onWorkspaceDeleted}
        />
      ) : null}

      {activityOpen ? (
        <ActivityDrawer open onClose={() => setActivityOpen(false)} workspace={workspace} />
      ) : null}

      {globalSearchOpen ? (
        <GlobalSearchModal
          open
          onClose={() => setGlobalSearchOpen(false)}
          workspace={workspace}
          onNavigate={(nextParentId) => {
            setTrashMode(false);
            setParentId(nextParentId);
            setSelectedIds(new Set());
          }}
          onPreview={(entry) => setPreview(entry)}
        />
      ) : null}

      {confirmTrashOpen ? (
        <ConfirmDialog
          open
          onClose={() => setConfirmTrashOpen(false)}
          title="Move to trash?"
          description={`${selectedEntries.length} item${
            selectedEntries.length === 1 ? "" : "s"
          } will move to the workspace trash. You can restore them later.`}
          confirmLabel="Move to trash"
          onConfirm={doTrash}
        />
      ) : null}

      {confirmEmptyTrashOpen ? (
        <ConfirmDialog
          open
          onClose={() => setConfirmEmptyTrashOpen(false)}
          title="Delete permanently?"
          description={
            purgeAllTrash
              ? "Every item in the trash and all of its stored versions will be erased from the server. This cannot be undone."
              : "The selected items and every stored version will be erased from the server. This cannot be undone."
          }
          confirmLabel="Delete forever"
          onConfirm={purgeAllTrash ? doEmptyTrash : doPurge}
        />
      ) : null}

      {moveTarget ? (
      <Modal
        open
        onClose={() => setMoveTarget(null)}
        title={`Move “${moveTarget?.meta.name ?? ""}”`}
        subtitle="Pick a destination folder."
        footer={
          <button type="button" onClick={() => setMoveTarget(null)} className={secondaryButtonClass}>
            Cancel
          </button>
        }
      >
        <div className="space-y-1.5">
          <button
            type="button"
            onClick={async () => {
              if (!moveTarget) return;
              await moveEntry(workspace.id, moveTarget, null);
              setMoveTarget(null);
              await reload();
            }}
            className="flex w-full items-center gap-2 border border-line bg-surface px-3 py-2 text-left text-xs text-slate-300 hover:border-line-strong"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> Workspace root
          </button>
          {moveLoading ? (
            <div className="flex items-center gap-2 px-3 py-4 text-xs text-slate-500">
              <Spinner /> Loading folders…
            </div>
          ) : moveFolders.length === 0 ? (
            <div className="px-3 py-4 text-xs text-slate-600">No other folders.</div>
          ) : (
            <div className="max-h-64 space-y-1 overflow-y-auto">
              {moveFolders.map((folder) => (
                <button
                  key={folder.id}
                  type="button"
                  onClick={async () => {
                    if (!moveTarget) return;
                    try {
                      await moveEntry(workspace.id, moveTarget, folder.id);
                      setMoveTarget(null);
                      await reload();
                    } catch (moveError) {
                      setError(
                        moveError instanceof Error ? moveError.message : "Could not move the entry.",
                      );
                    }
                  }}
                  className="flex w-full items-center gap-2 border border-line bg-surface px-3 py-2 text-left text-xs text-slate-300 hover:border-line-strong"
                >
                  <FileGlyph kind="folder" className="h-4 w-4" />
                  {folder.meta.name}
                </button>
              ))}
            </div>
          )}
        </div>
      </Modal>
      ) : null}

      {preview ? (
        <EntryPreviewModal
          key={preview.id}
          workspace={workspace}
          entry={preview}
          onClose={() => setPreview(null)}
          onChanged={() => void reload()}
        />
      ) : null}
    </div>
  );
}
