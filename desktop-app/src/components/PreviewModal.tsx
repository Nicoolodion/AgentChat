import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "./Markdown";
import { ipc } from "../lib/ipc";
import { isPreviewableFile } from "../lib/preview";
import type { PreviewTarget } from "./PreviewContext";

type LoadedFile = {
  name: string;
  mimeType: string;
  size: number;
  base64: string;
};

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeText(b64: string): string {
  try {
    return new TextDecoder("utf-8").decode(base64ToBytes(b64));
  } catch {
    return "";
  }
}

function prettySize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function classify(mimeRaw: string, name: string) {
  const mime = mimeRaw.toLowerCase();
  const isSvg = mime === "image/svg+xml";
  const isImage = mime.startsWith("image/") && !isSvg;
  const isPdf = mime === "application/pdf";
  const isMarkdown = mime === "text/markdown" || /\.mdx?$/i.test(name);
  const isText =
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/toml" ||
    mime === "application/sql" ||
    mime.includes("javascript") ||
    mime.includes("xml") ||
    /\.(md|mdx|json|js|mjs|cjs|ts|tsx|jsx|py|css|scss|sh|yaml|yml|toml|ini|env|sql|xml|svg|txt|log|csv|tsv|html?)$/i.test(
      name,
    );
  const isAudio = mime.startsWith("audio/");
  const isVideo = mime.startsWith("video/");
  return { isImage, isPdf, isMarkdown, isText, isAudio, isVideo };
}

export function PreviewModal({
  target,
  chatId,
  onClose,
}: {
  target: PreviewTarget;
  chatId: string | null;
  onClose: () => void;
}) {
  const [file, setFile] = useState<LoadedFile | null>(() =>
    target.base64
      ? {
          name: target.name ?? target.path.split("/").pop() ?? "file",
          mimeType: target.mimeType ?? "application/octet-stream",
          size: target.size ?? 0,
          base64: target.base64,
        }
      : null,
  );
  const [loading, setLoading] = useState(!target.base64);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const objectUrlRef = useRef<string | null>(null);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const effectiveChatId = target.chatId ?? chatId;
  const fileName = target.name ?? target.path.split("/").pop() ?? "file";
  const openLocally = Boolean(
    effectiveChatId &&
      !target.base64 &&
      !target.cloudAttachmentId &&
      !isPreviewableFile(fileName, target.mimeType),
  );
  const runFileAction = useCallback(
    async (action: "open" | "reveal") => {
      if (!effectiveChatId) return;
      try {
        await ipc.localFileAction(effectiveChatId, target.path, action);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [effectiveChatId, target.path],
  );

  useEffect(() => {
    if (!openLocally) return;
    void runFileAction("open").finally(() => onClose());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openLocally]);

  useEffect(() => {
    if (target.base64 || openLocally) return;
    let active = true;
    setLoading(true);
    setError(null);
    const load = async () => {
      if (!effectiveChatId && !target.cloudAttachmentId) {
        setError("No chat selected for this file.");
        setLoading(false);
        return;
      }
      try {
        const res = target.cloudAttachmentId
          ? await ipc.cloudAttachmentRead(target.cloudAttachmentId)
          : await ipc.localWorkspaceFileRead(effectiveChatId!, target.path);
        if (!active) return;
        setFile({
          name: target.name ?? target.path.split("/").pop() ?? "file",
          mimeType:
            (target.cloudAttachmentId ? res.mimeType : res.mimeType) ??
            target.mimeType ??
            "application/octet-stream",
          size: res.size ?? target.size ?? 0,
          base64: res.base64,
        });
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [effectiveChatId, openLocally, target.base64, target.mimeType, target.name, target.path, target.size]);

  const kind = useMemo(
    () => classify(file?.mimeType ?? target.mimeType ?? "", file?.name ?? target.name ?? target.path),
    [file, target.mimeType, target.name, target.path],
  );
  const isPdf = kind.isPdf;
  useEffect(() => {
    if (!file || !isPdf || objectUrlRef.current) return;
    const bytes = base64ToBytes(file.base64);
    const blob = new Blob([bytes as BlobPart], { type: "application/pdf" });
    const url = URL.createObjectURL(blob);
    objectUrlRef.current = url;
    setObjectUrl(url);
    return () => {
      // Keep until unmount; cleanup handled below.
    };
  }, [file, isPdf]);
  useEffect(
    () => () => {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    },
    [],
  );

  const dataUrl = file ? `data:${file.mimeType};base64,${file.base64}` : null;
  const textContent = file && (kind.isText || kind.isMarkdown) ? decodeText(file.base64) : null;

  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const copyPath = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(target.path);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setError("Could not copy path to clipboard.");
    }
  }, [target.path]);

  const download = useCallback(() => {
    if (!file) return;
    const bytes = base64ToBytes(file.base64);
    const blob = new Blob([bytes as BlobPart], { type: file.mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = file.name;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  }, [file]);

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      style={{ alignItems: "center", justifyContent: "center", zIndex: 60 }}
    >
      <div
        className="dialog preview-dialog"
        onClick={(e) => e.stopPropagation()}
        role="document"
      >
        <div className="preview-head">
          <div className="col" style={{ gap: 2, minWidth: 0 }}>
            <div className="preview-name" title={file?.name ?? target.name ?? target.path}>
              {file?.name ?? target.name ?? target.path.split("/").pop() ?? "File"}
            </div>
            <div className="preview-meta">
              <span>{file?.mimeType ?? target.mimeType ?? "loading…"}</span>
              {file && <span>· {prettySize(file.size)}</span>}
              <span className="preview-path" title={target.path}>
                · {target.path}
              </span>
            </div>
          </div>
          <div className="preview-actions">
            {effectiveChatId && (
              <>
                <button className="btn small" onClick={() => void runFileAction("open")} title="Open with default app">
                  Open
                </button>
                <button className="btn small" onClick={() => void runFileAction("reveal")} title="Show in file manager">
                  Show in folder
                </button>
              </>
            )}
            <button className="btn small" onClick={() => void copyPath()} title="Copy workspace path">
              {copied ? "Copied" : "Copy path"}
            </button>
            {file && (
              <button className="btn small" onClick={download} title="Save a copy">
                Save
              </button>
            )}
            <button className="btn ghost small" onClick={onClose} title="Close (Esc)">
              ✕
            </button>
          </div>
        </div>
        <div className="preview-body">
          {loading && <div className="preview-placeholder">Loading preview…</div>}
          {error && !loading && <div className="banner error">{error}</div>}
          {!loading && file && (
            <>
              {kind.isImage && dataUrl && (
                <div className="preview-image-wrap">
                  <img src={dataUrl} alt={file.name} className="preview-image" />
                </div>
              )}
              {kind.isPdf && (objectUrl || dataUrl) && (
                <iframe
                  src={objectUrl ?? dataUrl ?? undefined}
                  title={file.name}
                  className="preview-pdf"
                />
              )}
              {kind.isMarkdown && textContent !== null && (
                <div className="preview-markdown">
                  <Markdown text={textContent} className="msg-body" />
                </div>
              )}
              {kind.isText && !kind.isMarkdown && textContent !== null && (
                <pre className="preview-text">{textContent}</pre>
              )}
              {kind.isAudio && dataUrl && (
                <div className="preview-media">
                  <audio src={dataUrl} controls />
                </div>
              )}
              {kind.isVideo && dataUrl && (
                <div className="preview-media">
                  <video src={dataUrl} controls className="preview-video" />
                </div>
              )}
              {!kind.isImage &&
                !kind.isPdf &&
                !kind.isText &&
                !kind.isMarkdown &&
                !kind.isAudio &&
                !kind.isVideo && (
                  <div className="preview-placeholder">
                    <div>This file type cannot be previewed inline.</div>
                    <div className="preview-meta">{file.mimeType}</div>
                    <button className="btn small" onClick={download}>
                      Save a copy
                    </button>
                  </div>
                )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
