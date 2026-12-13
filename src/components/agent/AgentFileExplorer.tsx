"use client";

import { useState, useEffect, useCallback } from "react";
import {
  Folder,
  FolderOpen,
  File,
  FileImage,
  FileSpreadsheet,
  FileText,
  Globe,
  Archive,
  Music,
  Film,
  RefreshCw,
  Upload,
  Download,
  Eye,
  ArrowUp,
  EyeOff,
} from "lucide-react";
import type { SandboxFileInfo } from "@/lib/agent/types";
import { cn } from "@/lib/ui";

export function AgentFileExplorer({
  sessionId,
  onPreview,
}: {
  sessionId: string;
  onPreview?: (file: { path: string; name: string; mimeType: string }) => void;
}) {
  const [tree, setTree] = useState<Map<string, SandboxFileInfo[]>>(new Map());
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set(["/"]));
  const [currentPath, setCurrentPath] = useState("/");
  // Internal working dirs/files (e.g. .home, .docx-work, .session_images,
  // .session_state.pkl, .iso_migrated) are hidden by default to keep the tree
  // focused on user-relevant output. "Advanced" reveals them.
  const [showHidden, setShowHidden] = useState(false);

  const loadFiles = useCallback(
    async (path: string) => {
      setLoadingPaths((prev) => {
        const next = new Set(prev);
        next.add(path);
        return next;
      });
      try {
        const res = await fetch(
          `/api/agent/sessions/${sessionId}/files?path=${encodeURIComponent(path)}`
        );
        if (!res.ok) throw new Error("Failed to load files");
        const data = (await res.json()) as { files: SandboxFileInfo[] };
        setTree((prev) => {
          const next = new Map(prev);
          next.set(path, data.files);
          return next;
        });
      } catch {
        setTree((prev) => {
          const next = new Map(prev);
          next.set(path, []);
          return next;
        });
      } finally {
        setLoadingPaths((prev) => {
          const next = new Set(prev);
          next.delete(path);
          return next;
        });
      }
    },
    [sessionId]
  );

  useEffect(() => {
    if (sessionId) {
      loadFiles(currentPath); // eslint-disable-line react-hooks/set-state-in-effect
    }
  }, [sessionId, currentPath, loadFiles]);

  // Only toggle the expand/collapse state here; directory listing is loaded
  // exclusively by the [currentPath] effect above, so navigating a directory
  // does not double-fetch.
  function toggleExpand(path: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function getIcon(file: SandboxFileInfo, isOpen?: boolean) {
    if (file.isDirectory) return isOpen ? FolderOpen : Folder;
    if (file.mimeType?.startsWith("image/")) return FileImage;
    if (file.mimeType?.startsWith("audio/")) return Music;
    if (file.mimeType?.startsWith("video/")) return Film;
    if (file.mimeType === "application/pdf") return FileText;
    if (file.mimeType === "text/html") return Globe;
    if (file.mimeType === "application/zip" || file.mimeType?.includes("compressed")) return Archive;
    if (file.mimeType?.startsWith("text/")) return FileText;
    if (file.mimeType?.includes("officedocument")) return FileSpreadsheet;
    return File;
  }

  function getIconColor(file: SandboxFileInfo): string {
    if (file.isDirectory) return "text-amber-300";
    if (file.mimeType?.startsWith("image/")) return "text-teal-300";
    if (file.mimeType?.startsWith("audio/")) return "text-pink-400";
    if (file.mimeType?.startsWith("video/")) return "text-purple-400";
    if (file.mimeType === "application/pdf") return "text-red-400";
    if (file.mimeType === "text/html") return "text-blue-400";
    if (file.mimeType === "application/zip" || file.mimeType?.includes("compressed")) return "text-amber-400";
    if (file.mimeType?.startsWith("text/")) return "text-slate-300";
    if (file.mimeType?.includes("officedocument")) return "text-blue-400";
    return "text-slate-400";
  }

  function formatSize(size: number): string {
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  }

  /** Compact, fixed-width last-modified label (full date on hover). */
  function formatModified(value: string): string {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "";
    return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }

  function fullModified(value: string): string {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toLocaleString() : "";
  }

  function canPreview(file: SandboxFileInfo): boolean {
    if (file.isDirectory) return false;
    if (!file.mimeType) return false;
    const previewable = [
      "image/",
      "audio/",
      "video/",
      "text/",
      "text/html",
      "application/json",
      "application/pdf",
      "application/zip",
      "application/x-zip-compressed",
      "application/vnd.openxmlformats-officedocument",
    ];
    return previewable.some((p) => file.mimeType!.startsWith(p));
  }

  function downloadUrl(file: SandboxFileInfo): string {
    return `/api/agent/sessions/${sessionId}/files/download?path=${encodeURIComponent(
      file.path
    )}`;
  }

  async function handleUpload(event: React.ChangeEvent<HTMLInputElement>) {
    const files = event.target.files;
    if (!files || files.length === 0) return;

    const formData = new FormData();
    for (const file of files) {
      formData.append("files", file);
    }

    try {
      const res = await fetch(`/api/agent/sessions/${sessionId}/files/upload`, {
        method: "POST",
        body: formData,
        headers: { "X-Requested-With": "ChatInterface" },
      });
      if (!res.ok) throw new Error("Upload failed");
      await loadFiles(currentPath);
    } catch {
      // ignore
    }
  }

  const parentPath =
    currentPath === "/"
      ? null
      : currentPath.replace(/\/$/, "").split("/").slice(0, -1).join("/") || "/";

  const currentFiles = tree.get(currentPath) ?? [];
  const loading = loadingPaths.has(currentPath);

  // Hide internal/dotfile entries at the workspace root unless "Advanced" is on.
  const visibleFiles =
    showHidden || currentPath !== "/"
      ? currentFiles
      : currentFiles.filter((f) => !f.name.startsWith("."));

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-line px-3 py-2">
        <div className="flex items-center gap-1 font-mono text-[11px] text-slate-500">
          {parentPath !== null && (
            <button
              onClick={() => setCurrentPath(parentPath)}
              className="rounded-sm p-0.5 text-slate-500 transition hover:bg-surface-soft hover:text-white"
              title="Go up"
            >
              <ArrowUp className="h-3 w-3" />
            </button>
          )}
          <span className="font-mono">{currentPath}</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={() => loadFiles(currentPath)}
            className="rounded-sm p-1 text-slate-500 transition hover:bg-surface-soft hover:text-white"
            title="Refresh"
            disabled={loading}
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </button>
          {currentPath === "/" && (
            <button
              onClick={() => setShowHidden((v) => !v)}
              className={cn(
                "rounded-sm p-1 transition hover:bg-surface-soft",
                showHidden ? "text-slate-200" : "text-slate-500 hover:text-white",
              )}
              title={showHidden ? "Hide internal files" : "Show internal files (Advanced)"}
            >
              {(showHidden ? <Eye className="mt-px h-3.5 w-3.5" /> : <EyeOff className="mt-px h-3.5 w-3.5" />)}
            </button>
          )}
          <label className="cursor-pointer rounded-sm p-1 text-slate-500 transition hover:bg-surface-soft hover:text-white">
            <Upload className="mt-px h-3.5 w-3.5" />
            <input type="file" multiple className="hidden" onChange={handleUpload} />
          </label>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-2 py-2">
        {loading && visibleFiles.length === 0 && (
          <div className="flex h-full items-center justify-center text-slate-600">
            <RefreshCw className="h-4 w-4 animate-spin" />
          </div>
        )}

        {!loading && visibleFiles.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-slate-600">
            <FolderOpen className="h-6 w-6" />
            <p className="font-mono text-xs">
              {currentPath === "/" ? "workspace empty" : "folder empty"}
            </p>
            {currentPath === "/" && (
              <p className="font-mono text-[10px]">upload files or run the agent to create files</p>
            )}
          </div>
        )}

        {visibleFiles.length > 0 && (
          <div className="mb-1 flex items-center justify-end gap-2 px-2 font-mono text-[9px] uppercase tracking-[0.12em] text-slate-700">
            <span className="w-12 text-right">Modified</span>
            <span className="w-14 text-right">Size</span>
          </div>
        )}

        {visibleFiles.map((file) => {
          const isOpen = expanded.has(file.path);
          const Icon = getIcon(file, isOpen);
          return (
            <div
              key={file.path}
              className="group relative flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 transition hover:bg-surface-soft"
            >
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 rounded-sm py-1.5 text-left"
                onClick={(e) => {
                  // Don't navigate when clicking action buttons
                  const target = e.target as HTMLElement;
                  if (target.closest("[data-action]")) return;
                  if (file.isDirectory) {
                    setCurrentPath(file.path);
                    toggleExpand(file.path);
                  } else {
                    onPreview?.({
                      path: file.path,
                      name: file.name,
                      mimeType: file.mimeType ?? "application/octet-stream",
                    });
                  }
                }}
                aria-label={file.isDirectory ? `Open folder ${file.name}` : `Preview ${file.name}`}
              >
                <Icon className={`h-4 w-4 shrink-0 ${getIconColor(file)}`} />
                <span className="min-w-0 flex-1 truncate text-xs text-slate-300">
                  {file.name}
                </span>
              </button>

              <div className="absolute right-1 top-1/2 z-10 flex -translate-y-1/2 items-center gap-1 rounded-sm bg-surface/95 px-1 opacity-0 shadow-sm transition group-hover:opacity-100 group-focus-within:opacity-100">
                {canPreview(file) && (
                  <button
                    data-action
                    onClick={(e) => {
                      e.stopPropagation();
                      onPreview?.({
                        path: file.path,
                        name: file.name,
                        mimeType: file.mimeType ?? "application/octet-stream",
                      });
                    }}
                    className="rounded-sm p-1 text-slate-500 transition hover:bg-surface-raised hover:text-white"
                    title="Preview"
                    aria-label={`Preview ${file.name}`}
                  >
                    <Eye className="mt-px h-3.5 w-3.5" />
                  </button>
                )}
                <a
                  data-action
                  href={downloadUrl(file)}
                  download
                  onClick={(e) => e.stopPropagation()}
                  className="rounded-sm p-1 text-slate-500 transition hover:bg-surface-raised hover:text-white"
                  title="Download"
                  aria-label={`Download ${file.name}`}
                >
                  <Download className="mt-px h-3.5 w-3.5" />
                </a>
              </div>

              <div className="flex shrink-0 items-center gap-2 font-mono text-[10px] text-slate-600 transition-opacity group-hover:opacity-0">
                <span
                  className="w-12 whitespace-nowrap text-right tabular-nums"
                  title={fullModified(file.modifiedAt)}
                >
                  {formatModified(file.modifiedAt)}
                </span>
                {!file.isDirectory && (
                  <span className="w-14 whitespace-nowrap text-right tabular-nums">
                    {formatSize(file.size)}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
