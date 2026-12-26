import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isValidElement } from "react";

export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy execCommand fallback.
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-1000px";
    textarea.style.left = "-1000px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function extractTextFromChildren(node: ReactNode): string {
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
  label = "Copy",
  onCopied,
}: {
  text: string;
  className?: string;
  label?: string;
  onCopied?: () => void;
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
    void copyText(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      onCopied?.();
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    });
  }, [onCopied, text]);

  return (
    <button
      type="button"
      className={className ?? "copy-btn"}
      onClick={handleCopy}
      disabled={!text}
      aria-label={copied ? "Copied" : label}
      title={copied ? "Copied" : label}
    >
      {copied ? "Copied" : label}
    </button>
  );
});

export const CodeBlock = memo(function CodeBlock({ children }: { children?: ReactNode }) {
  const text = useMemo(() => extractTextFromChildren(children), [children]);
  return (
    <div className="code-block">
      <CopyButton text={text} label="Copy code" className="copy-btn code-copy" />
      <pre>{children}</pre>
    </div>
  );
});
