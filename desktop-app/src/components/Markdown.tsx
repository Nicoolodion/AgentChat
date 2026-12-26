import { useEffect, useMemo, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkBreaks from "remark-breaks";
import rehypeKatex from "rehype-katex";
import type { Pluggable } from "unified";
import { openUrl } from "@tauri-apps/plugin-opener";

import { CodeBlock } from "./CopyButton";
import { usePreview, type PreviewContextValue } from "./PreviewContext";

const REHYPE_PLUGINS: Pluggable[] = [[rehypeKatex, { throwOnError: false, errorColor: "#fb7185" }]];

function isLocalPath(value: string): boolean {
  const url = value.trim();
  if (!url) return false;
  if (/^(data|blob):/i.test(url)) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return false;
  if (url.startsWith("//")) return false;
  if (url.startsWith("#")) return false;
  return true;
}

function mimeFromName(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".md") || lower.endsWith(".mdx")) return "text/markdown";
  return undefined;
}

/**
 * Preprocess display math so that a multi-line $$ block whose content starts
 * on the same line as the opening fence (e.g. $$\begin{aligned}) and ends on
 * the same line as the closing fence renders correctly. remark-math treats
 * text after an opening $$ on the fence line as a language/meta token and
 * drops it, and misses a closing $$ that is not at the start of a line.
 */
export function normalizeDisplayMath(input: string): string {
  const lines = input.split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceMarker = "";
  let inMath = false;
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (!inMath && fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceMarker = fenceMatch[1][0];
      } else if (fenceMatch[1][0] === fenceMarker) {
        inFence = false;
        fenceMarker = "";
      }
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    if (!inMath) {
      const openMatch = line.match(/^(\s*)\$\$(.*)$/);
      if (openMatch) {
        const indent = openMatch[1];
        const rest = openMatch[2];
        const hasClosing = rest.includes("$$");
        if (hasClosing) {
          out.push(line);
          continue;
        }
        if (rest.trim().length > 0) {
          inMath = true;
          out.push(`${indent}$$`);
          out.push(rest.replace(/^\s+/, ""));
        } else {
          // Standard fence with nothing after $$; leave untouched.
          out.push(line);
        }
        continue;
      }
      out.push(line);
      continue;
    }
    // Inside a multiline display math block; close when $$ appears on the line.
    const closeIdx = line.indexOf("$$");
    if (closeIdx >= 0) {
      const before = line.slice(0, closeIdx);
      const after = line.slice(closeIdx + 2);
      if (before.trim().length > 0) out.push(before.replace(/\s+$/, ""));
      out.push("$$");
      if (after.trim().length > 0) out.push(after.trimStart());
      inMath = false;
    } else {
      out.push(line);
    }
  }
  return out.join("\n");
}

function SafeImage({
  src,
  alt,
  title,
  preview,
}: {
  src?: string | Blob;
  alt?: string;
  title?: string;
  preview: PreviewContextValue | null;
}) {
  const url = typeof src === "string" ? src.trim() : "";
  const [resolved, setResolved] = useState<string | null>(null);
  const local = isLocalPath(url);
  useEffect(() => {
    if (!local || !url || !preview) return;
    let active = true;
    void preview.resolveLocalFileUrl(url).then((result) => {
      if (active) setResolved(result);
    });
    return () => {
      active = false;
    };
  }, [local, preview, url]);
  if (!url) return null;
  const isRemote = /^[a-z][a-z0-9+.-]*:/i.test(url)
    ? !/^(data|blob):/i.test(url)
    : url.startsWith("//");
  if (isRemote) {
    return (
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => {
          e.preventDefault();
          void openUrl(url).catch(() => window.open(url, "_blank", "noopener,noreferrer"));
        }}
      >
        {alt ? `[image: ${alt}]` : "[remote image]"}
      </a>
    );
  }
  if (local && preview) {
    const name = alt || url.split("/").pop() || "image";
    return (
      <button
        type="button"
        className="md-image-button"
        title={title ?? `Preview ${url}`}
        onClick={() =>
          preview.openPreview({
            path: url,
            name,
            mimeType: mimeFromName(name),
          })
        }
      >
        {resolved ? (
          <img src={resolved} alt={alt ?? ""} title={title} />
        ) : (
          <span className="md-image-placeholder">[{alt || "image"}]</span>
        )}
      </button>
    );
  }
  return <img src={url} alt={alt ?? ""} title={title} />;
}

function buildComponents(preview: PreviewContextValue | null): Components {
  return {
    a: ({ href, children, title }) => {
      const target = typeof href === "string" ? href.trim() : "";
      if (target && isLocalPath(target) && preview) {
        const name = target.split("/").pop() || target;
        return (
          <a
            href={target}
            title={title ?? `Preview ${target}`}
            onClick={(e) => {
              e.preventDefault();
              preview.openPreview({ path: target, name, mimeType: mimeFromName(name) });
            }}
          >
            {children}
          </a>
        );
      }
      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          title={title}
          onClick={(e) => {
            if (!target || target.startsWith("#")) return;
            e.preventDefault();
            void openUrl(target).catch(() =>
              window.open(target, "_blank", "noopener,noreferrer"),
            );
          }}
        >
          {children}
        </a>
      );
    },
    img: ({ src, alt, title }) => (
      <SafeImage src={src} alt={alt} title={title} preview={preview} />
    ),
    pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
    code: ({ className, children }) => {
      const isBlock = Boolean(className?.includes("language-"));
      if (isBlock) return <code className={className}>{children}</code>;
      return <code>{children}</code>;
    },
    table: ({ children }) => (
      <div className="md-table-wrap">
        <table>{children}</table>
      </div>
    ),
  };
}

export function Markdown({
  text,
  className = "msg-body",
  breaks = false,
}: {
  text: string;
  className?: string;
  breaks?: boolean;
}) {
  const preview = usePreview();
  const components = useMemo(() => buildComponents(preview), [preview]);
  const normalized = useMemo(() => normalizeDisplayMath(text), [text]);
  return (
    <div className={className}>
      <ReactMarkdown
        remarkPlugins={breaks ? [remarkGfm, remarkBreaks, remarkMath] : [remarkGfm, remarkMath]}
        rehypePlugins={REHYPE_PLUGINS}
        components={components}
      >
        {normalized}
      </ReactMarkdown>
    </div>
  );
}
