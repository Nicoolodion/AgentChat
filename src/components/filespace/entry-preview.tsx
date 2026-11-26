"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Download,
  History,
  LoaderCircle,
  RotateCcw,
  ShieldCheck,
  Star,
  Trash2,
  TriangleAlert,
  Upload,
  X,
} from "lucide-react";

import {
  decryptEntryMetadata,
  formatBytes,
} from "@/lib/filespace/crypto";
import {
  formatDateTime,
  formatRelativeTime,
  fsJson,
} from "@/components/filespace/api";
import { useFilespace } from "@/components/filespace/use-filespace";
import {
  Avatar,
  FileGlyph,
  primaryButtonClass,
  secondaryButtonClass,
} from "@/components/filespace/ui-bits";
import type {
  EntryDto,
  EntryView,
  VersionDto,
  WorkspaceView,
} from "@/components/filespace/types";
import { cn } from "@/lib/ui";

type PreviewKind = "image" | "pdf" | "video" | "audio" | "text" | "none";

const BINARY_EXTENSIONS = new Set([
  "exe",
  "dll",
  "sys",
  "msi",
  "com",
  "bat",
  "cmd",
  "scr",
  "bin",
  "so",
  "dylib",
  "iso",
  "dmg",
  "deb",
  "rpm",
  "apk",
  "jar",
  "class",
  "zip",
  "7z",
  "rar",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "cab",
  "psd",
  "ico",
  "ttf",
  "otf",
  "woff",
  "woff2",
]);

function previewKind(mime: string | undefined, name: string): PreviewKind {
  const normalized = (mime ?? "").toLowerCase();
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  if (BINARY_EXTENSIONS.has(extension)) return "none";
  if (normalized.startsWith("image/")) return "image";
  if (normalized === "application/pdf" || extension === "pdf") return "pdf";
  if (normalized.startsWith("video/")) return "video";
  if (normalized.startsWith("audio/")) return "audio";
  if (
    normalized.startsWith("text/") ||
    ["txt", "md", "markdown", "json", "csv", "xml", "log", "yml", "yaml", "ts", "tsx", "js", "jsx", "css", "html", "sh", "py", "rs", "go", "java", "c", "cpp", "sql"].includes(extension)
  ) {
    return "text";
  }
  return "none";
}

export function EntryPreviewModal({
  workspace,
  entry: initialEntry,
  onClose,
  onChanged,
}: {
  workspace: WorkspaceView;
  entry: EntryView;
  onClose: () => void;
  onChanged: () => void;
}) {
  const {
    loadEntryBlob,
    downloadEntry,
    downloadEntryClean,
    fetchVersions,
    restoreVersion,
    deleteVersion,
    updateEntryMeta,
    addVersion,
  } = useFilespace();
  const [entry, setEntry] = useState(initialEntry);
  const [loading, setLoading] = useState(true);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [blob, setBlob] = useState<Blob | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [versions, setVersions] = useState<VersionDto[]>([]);
  const [showVersions, setShowVersions] = useState(false);
  const [busyVersion, setBusyVersion] = useState<string | null>(null);
  const [starBusy, setStarBusy] = useState(false);
  const [versionBusy, setVersionBusy] = useState(false);
  const [versionProgress, setVersionProgress] = useState(0);
  const urlRef = useRef<string | null>(null);
  const versionInputRef = useRef<HTMLInputElement | null>(null);
  const starred = entry.meta.starred === true;

  const kind = useMemo(
    () => (entry.kind === "file" ? previewKind(entry.meta.mime, entry.meta.name) : "none"),
    [entry],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await Promise.resolve();
      if (cancelled) return;
      setError(null);
      setProgress(0);
      setBlob(null);
      setText(null);
      setUrl(null);

      if (kind === "none") {
        // Do not download/decrypt binaries just to tell the user they cannot be
        // previewed. The download buttons fetch them only when asked.
        setLoading(false);
        return;
      }

      setLoading(true);
      try {
        const { blob: decrypted } = await loadEntryBlob(
          workspace.id,
          entry,
          undefined,
          (processed) => {
            if (!cancelled) setProgress(processed);
          },
        );
        if (cancelled) return;
        setBlob(decrypted);
        if (kind === "text") {
          const content = await decrypted.text();
          if (!cancelled) setText(content.slice(0, 500_000));
        } else if (
          kind === "image" ||
          kind === "pdf" ||
          kind === "video" ||
          kind === "audio"
        ) {
          // Give the object URL the expected MIME so the browser renders it.
          // Only PDFs use an <iframe> (with a forced application/pdf type);
          // images/video/audio use their own elements and text is rendered
          // escaped, so a mislabeled HTML payload is never executed.
          const viewBlob = new Blob([decrypted], {
            type:
              kind === "pdf"
                ? "application/pdf"
                : entry.meta.mime || "application/octet-stream",
          });
          const objectUrl = URL.createObjectURL(viewBlob);
          urlRef.current = objectUrl;
          if (!cancelled) setUrl(objectUrl);
        }
      } catch (loadError) {
        if (!cancelled) {
          setError(
            loadError instanceof Error ? loadError.message : "Could not decrypt the file.",
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
      }
    };
  }, [entry, kind, loadEntryBlob, workspace.id]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function loadVersions() {
    try {
      const list = await fetchVersions(workspace.id, entry.id);
      setVersions(list);
      setShowVersions(true);
    } catch (versionError) {
      setError(versionError instanceof Error ? versionError.message : "Could not load versions.");
    }
  }

  async function refreshEntry() {
    const refreshed = await fsJson<{ entry: EntryDto }>(
      `/api/filespace/workspaces/${workspace.id}/entries/${entry.id}`,
    );
    const meta = await decryptEntryMetadata(
      refreshed.entry.encryptedMetadata,
      workspace.key,
      workspace.id,
    );
    setEntry({ ...refreshed.entry, meta });
  }

  async function uploadNewVersion(file: File) {
    setVersionBusy(true);
    setVersionProgress(0);
    setError(null);
    try {
      await addVersion(workspace.id, entry, file, (processed) => {
        setVersionProgress(processed);
      });
      await refreshEntry();
      onChanged();
      await loadVersions();
    } catch (versionError) {
      setError(
        versionError instanceof Error ? versionError.message : "Could not upload the new version.",
      );
    } finally {
      setVersionBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-950/85 p-3 backdrop-blur-sm md:p-6">
      <input
        ref={versionInputRef}
        type="file"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void uploadNewVersion(file);
        }}
      />
      <div className="animate-rise-in flex h-full max-h-[900px] w-full max-w-6xl flex-col border border-line-strong bg-surface shadow-2xl shadow-black/60">
        <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            {entry.kind === "file" ? (
              <FileGlyph kind="file" mime={entry.meta.mime} name={entry.meta.name} className="h-4 w-4" />
            ) : null}
            <div className="min-w-0">
              <div className="truncate font-display text-sm font-semibold text-white">
                {entry.meta.name}
              </div>
              <div className="flex items-center gap-1.5 font-mono text-[9px] uppercase tracking-[0.16em] text-slate-600">
                <ShieldCheck className="h-3 w-3 text-accent" /> decrypted locally
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={async () => {
                setStarBusy(true);
                try {
                  const updated = await updateEntryMeta(workspace.id, entry, {
                    starred: !starred,
                  });
                  setEntry(updated);
                  onChanged();
                } finally {
                  setStarBusy(false);
                }
              }}
              disabled={starBusy}
              className={cn(
                "inline-flex items-center gap-1.5 border px-2.5 py-1.5 text-xs transition",
                starred
                  ? "border-warn/40 bg-warn/10 text-warn"
                  : "border-line bg-surface text-slate-400 hover:text-white",
              )}
              title={starred ? "Remove star" : "Star this file"}
            >
              <Star className={cn("h-3.5 w-3.5", starred && "fill-current")} />
              <span className="hidden sm:inline">{starred ? "Starred" : "Star"}</span>
            </button>
            <button
              type="button"
              onClick={() => void downloadEntry(workspace.id, entry)}
              className={secondaryButtonClass}
            >
              <Download className="h-3.5 w-3.5" /> <span className="hidden sm:inline">Download</span>
            </button>
            <button
              type="button"
              onClick={() => void downloadEntryClean(workspace.id, entry)}
              className={secondaryButtonClass}
              title="Download with embedded metadata removed where the format allows it"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Clean download</span>
            </button>
            <button
              type="button"
              onClick={() => versionInputRef.current?.click()}
              disabled={versionBusy}
              className={secondaryButtonClass}
              title="Upload a new version of this file"
            >
              {versionBusy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
              <span className="hidden sm:inline">
                {versionBusy ? formatBytes(versionProgress) : "New version"}
              </span>
            </button>
            <button
              type="button"
              onClick={() => void loadVersions()}
              className={secondaryButtonClass}
            >
              <History className="h-3.5 w-3.5" /> <span className="hidden sm:inline">Versions</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close preview"
              className="rounded-sm p-2 text-slate-500 transition hover:bg-surface-soft hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="grid min-h-0 flex-1 md:grid-cols-[minmax(0,1fr)_300px]">
          <div className="relative flex min-h-[300px] items-center justify-center overflow-auto border-b border-line bg-[#07090d] p-4 md:border-b-0 md:border-r">
            {loading ? (
              <div className="flex flex-col items-center gap-3 text-slate-500">
                <LoaderCircle className="h-8 w-8 animate-spin text-accent" />
                <div className="font-mono text-[10px] uppercase tracking-[0.18em]">
                  decrypting {entry.meta.size ? formatBytes(entry.meta.size) : ""}
                  {progress > 0 ? ` · ${formatBytes(progress)}` : ""}
                </div>
              </div>
            ) : error ? (
              <div className="max-w-sm border border-danger/30 bg-danger/10 p-4 text-center text-xs text-danger">
                {error}
              </div>
            ) : kind === "image" && url ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={url}
                alt={entry.meta.name}
                className="max-h-full max-w-full object-contain"
              />
            ) : kind === "pdf" && url ? (
              <iframe
                src={`${url}#toolbar=1&navpanes=0&view=FitH`}
                title={entry.meta.name}
                referrerPolicy="no-referrer"
                className="h-full min-h-[500px] w-full bg-white"
              />
            ) : kind === "video" && url ? (
              <video src={url} controls className="max-h-full max-w-full" />
            ) : kind === "audio" && url ? (
              <div className="w-full max-w-md border border-line bg-surface p-6">
                <div className="mb-4 flex items-center gap-3">
                  <FileGlyph kind="file" mime={entry.meta.mime} name={entry.meta.name} className="h-8 w-8" />
                  <div className="truncate text-sm text-slate-200">{entry.meta.name}</div>
                </div>
                <audio src={url} controls className="w-full" />
              </div>
            ) : kind === "text" && text !== null ? (
              <pre className="h-full w-full overflow-auto whitespace-pre-wrap break-words border border-line bg-surface p-4 font-mono text-[11px] leading-relaxed text-slate-300">
                {text || "(empty file)"}
              </pre>
            ) : (
              <div className="flex max-w-sm flex-col items-center gap-3 text-center">
                <TriangleAlert className="h-10 w-10 text-slate-600" />
                <div className="text-xs text-slate-400">
                  This file type has no in-browser preview.
                </div>
                <div className="flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => void downloadEntry(workspace.id, entry)}
                    className={primaryButtonClass}
                  >
                    <Download className="h-3.5 w-3.5" /> Download
                  </button>
                  <button
                    type="button"
                    onClick={() => void downloadEntryClean(workspace.id, entry)}
                    className={secondaryButtonClass}
                  >
                    <ShieldCheck className="h-3.5 w-3.5" /> Download clean
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="min-h-0 overflow-y-auto">
            <div className="space-y-4 p-4">
              <div>
                <div className="font-mono text-[9px] uppercase tracking-[0.18em] text-slate-600">
                  Details
                </div>
                <dl className="mt-2 space-y-2 text-[11px]">
                  {[
                    ["Type", entry.meta.mime ?? "folder"],
                    ["Original size", entry.meta.size !== undefined ? formatBytes(entry.meta.size) : "—"],
                    ["Encrypted size", formatBytes(entry.size)],
                    ["Version", entry.currentVersion > 0 ? `v${entry.currentVersion}` : "—"],
                    ["Updated", formatDateTime(entry.updatedAt)],
                    ["Created", formatDateTime(entry.createdAt)],
                  ].map(([label, value]) => (
                    <div key={label} className="flex items-start justify-between gap-3">
                      <dt className="text-slate-600">{label}</dt>
                      <dd className="max-w-[170px] break-words text-right text-slate-300">
                        {value}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>

              {entry.meta.description ? (
                <div className="border border-line bg-surface-soft p-2.5 text-[11px] leading-relaxed text-slate-400">
                  {entry.meta.description}
                </div>
              ) : null}

              {entry.meta.tags && entry.meta.tags.length > 0 ? (
                <div className="flex flex-wrap gap-1">
                  {entry.meta.tags.map((tag) => (
                    <span
                      key={tag}
                      className="border border-line bg-surface px-1.5 py-0.5 font-mono text-[9px] text-slate-400"
                    >
                      {tag}
                    </span>
                  ))}
                </div>
              ) : null}

              {showVersions ? (
                <div className="border-t border-line pt-3">
                  <div className="mb-2 flex items-center justify-between">
                    <div className="font-mono text-[9px] uppercase tracking-[0.18em] text-slate-600">
                      Version history
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowVersions(false)}
                      className="text-[10px] text-slate-600 hover:text-slate-300"
                    >
                      hide
                    </button>
                  </div>
                  <div className="space-y-1.5">
                    {versions.length === 0 ? (
                      <div className="text-[10px] text-slate-600">No versions yet.</div>
                    ) : (
                      versions.map((version) => (
                        <div
                          key={version.id}
                          className={cn(
                            "border p-2",
                            version.current
                              ? "border-accent/30 bg-accent/5"
                              : "border-line bg-surface",
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="font-mono text-[10px] text-slate-300">
                              v{version.version}
                              {version.current ? (
                                <span className="ml-1 text-accent">current</span>
                              ) : null}
                            </div>
                            <div className="font-mono text-[9px] text-slate-600">
                              {formatRelativeTime(version.createdAt)}
                            </div>
                          </div>
                          <div className="mt-1 flex items-center justify-between gap-2">
                            <span className="font-mono text-[9px] text-slate-600">
                              {formatBytes(version.size)} ciphertext
                            </span>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                title="Download this version"
                                disabled={busyVersion === version.id}
                                onClick={async () => {
                                  setBusyVersion(version.id);
                                  try {
                                    await downloadEntry(workspace.id, entry, version);
                                  } finally {
                                    setBusyVersion(null);
                                  }
                                }}
                                className="p-1 text-slate-500 hover:text-accent"
                              >
                                <Download className="h-3 w-3" />
                              </button>
                              {!version.current ? (
                                <>
                                  <button
                                    type="button"
                                    title="Restore this version"
                                    disabled={busyVersion === version.id}
                                    onClick={async () => {
                                      setBusyVersion(version.id);
                                      try {
                                        await restoreVersion(workspace.id, entry.id, version.id);
                                        await refreshEntry();
                                        onChanged();
                                        await loadVersions();
                                      } finally {
                                        setBusyVersion(null);
                                      }
                                    }}
                                    className="p-1 text-slate-500 hover:text-ok"
                                  >
                                    <RotateCcw className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    title="Delete this version"
                                    disabled={busyVersion === version.id}
                                    onClick={async () => {
                                      setBusyVersion(version.id);
                                      try {
                                        await deleteVersion(workspace.id, entry.id, version.id);
                                        await loadVersions();
                                      } finally {
                                        setBusyVersion(null);
                                      }
                                    }}
                                    className="p-1 text-slate-500 hover:text-danger"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                </>
                              ) : (
                                <Check className="h-3 w-3 text-accent" />
                              )}
                            </div>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              ) : null}

              <div className="flex items-center justify-between border-t border-line pt-3">
                <div className="flex items-center gap-2">
                  <Avatar name={entry.meta.name} accent="#64748b" size={24} />
                  <div className="font-mono text-[9px] text-slate-600">
                    uploaded {formatRelativeTime(entry.createdAt)}
                  </div>
                </div>
                {blob ? (
                  <span className="font-mono text-[9px] text-slate-700">
                    {formatBytes(blob.size)}
                  </span>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
