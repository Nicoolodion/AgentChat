"use client";

/**
 * Shared copy affordances for message content:
 *
 * - `CopyButton` — small icon button that copies a string and flips to a check
 *   mark for a moment. Used once per message bubble (header row).
 * - `CodeBlock` — drop-in replacement for ReactMarkdown's `pre` renderer that
 *   overlays a copy button in the top-right corner of the block. The raw code
 *   text is recovered by walking the markdown AST children, so it works for
 *   any fenced block regardless of language.
 */

import { isValidElement, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";

import { cn } from "@/lib/ui";

/** Recursively flatten React children (markdown AST output) into plain text. */
function extractTextFromChildren(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractTextFromChildren).join("");
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode };
    return extractTextFromChildren(props.children);
  }
  return "";
}

export const CopyButton = memo(function CopyButton({
  text,
  className,
  iconClassName,
  label = "Copy",
}: {
  text: string;
  className?: string;
  iconClassName?: string;
  label?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = useCallback(() => {
    if (!text) return;
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 1500);
      },
      () => {
        // Clipboard unavailable (permissions / insecure context) — leave the
        // button state untouched rather than showing a false success.
      },
    );
  }, [text]);

  return (
    <button
      type="button"
      onClick={handleCopy}
      disabled={!text}
      aria-label={copied ? "Copied" : label}
      title={copied ? "Copied" : label}
      className={cn(
        "inline-flex items-center justify-center text-slate-500 transition hover:text-white disabled:pointer-events-none disabled:opacity-40",
        className,
      )}
    >
      {copied ? <Check className={iconClassName} /> : <Copy className={iconClassName} />}
    </button>
  );
});

export const CodeBlock = memo(function CodeBlock({
  children,
  preClassName,
}: {
  children?: ReactNode;
  preClassName?: string;
}) {
  const text = useMemo(() => extractTextFromChildren(children), [children]);

  return (
    <div className="group/code relative">
      <CopyButton
        text={text}
        label="Copy code"
        className="absolute right-1.5 top-1.5 z-10 border border-line bg-background/95 p-1 opacity-70 hover:border-accent/50 hover:text-accent group-hover/code:opacity-100"
        iconClassName="h-3 w-3"
      />
      <pre className={preClassName}>{children}</pre>
    </div>
  );
});
