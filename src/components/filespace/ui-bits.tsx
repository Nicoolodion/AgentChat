"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Check,
  Copy,
  File,
  FileArchive,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  Folder,
  LoaderCircle,
  Music,
  Presentation,
  Video,
  X,
} from "lucide-react";

import { cn } from "@/lib/ui";

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  width = "max-w-lg",
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: ReactNode;
  footer?: ReactNode;
  width?: string;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, open]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cn(
          "animate-rise-in w-full border border-line-strong bg-surface shadow-2xl shadow-black/50",
          width,
        )}
      >
        <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div>
            <h2 className="font-display text-base font-semibold text-white">{title}</h2>
            {subtitle ? (
              <p className="mt-1 font-mono text-[10px] leading-relaxed text-slate-500">
                {subtitle}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-sm p-1.5 text-slate-500 transition hover:bg-surface-soft hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="max-h-[70vh] overflow-y-auto px-5 py-4">{children}</div>
        {footer ? (
          <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle className={cn("h-4 w-4 animate-spin", className)} />;
}

export function Avatar({
  name,
  accent = "#2dd4bf",
  size = 28,
}: {
  name: string;
  accent?: string;
  size?: number;
}) {
  const letters = name
    .replace(/[^a-zA-Z0-9 _.-]/g, "")
    .split(/[\s_.-]+/)
    .filter(Boolean);
  const initials =
    letters.length === 0
      ? "?"
      : letters.length === 1
        ? letters[0].slice(0, 2).toUpperCase()
        : `${letters[0][0]}${letters[1][0]}`.toUpperCase();

  return (
    <span
      className="inline-flex shrink-0 items-center justify-center border border-white/10 font-mono font-semibold text-slate-950"
      style={{
        width: size,
        height: size,
        background: `linear-gradient(135deg, ${accent}, color-mix(in oklab, ${accent}, white 35%))`,
        fontSize: Math.max(9, Math.round(size * 0.36)),
      }}
      title={name}
    >
      {initials}
    </span>
  );
}

export function FileGlyph({
  kind,
  mime,
  name,
  className,
}: {
  kind: "folder" | "file";
  mime?: string;
  name?: string;
  className?: string;
}) {
  if (kind === "folder") return <Folder className={cn("h-5 w-5 text-warn", className)} />;
  const normalized = (mime ?? "").toLowerCase();
  const extension = (name ?? "").split(".").pop()?.toLowerCase() ?? "";
  const Icon = normalized.startsWith("image/")
    ? FileImage
    : normalized.startsWith("video/")
      ? Video
      : normalized.startsWith("audio/")
        ? Music
        : normalized.includes("pdf") || ["txt", "md", "csv", "rtf"].includes(extension)
          ? FileText
          : normalized.includes("zip") ||
              normalized.includes("tar") ||
              normalized.includes("rar") ||
              ["zip", "gz", "7z", "rar", "tar"].includes(extension)
            ? FileArchive
            : normalized.includes("spreadsheet") || ["xls", "xlsx", "ods"].includes(extension)
              ? FileSpreadsheet
              : normalized.includes("presentation") || ["ppt", "pptx", "odp"].includes(extension)
                ? Presentation
                : ["js", "ts", "tsx", "jsx", "json", "py", "rs", "go", "java", "c", "cpp", "sh", "html", "css"].includes(extension)
                  ? FileCode
                  : File;

  return <Icon className={cn("h-5 w-5 text-slate-400", className)} />;
}

export function CopyButton({
  value,
  label = "Copy",
  className,
}: {
  value: string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
        } catch {
          return;
        }
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1600);
      }}
      className={cn(
        "inline-flex items-center gap-1.5 border border-line bg-surface px-2.5 py-1.5 text-xs text-slate-300 transition hover:border-accent/50 hover:text-accent",
        className,
      )}
    >
      {copied ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
      {copied ? "Copied" : label}
    </button>
  );
}

export function ProgressBar({
  value,
  total,
  accent,
  className,
}: {
  value: number;
  total: number;
  accent?: string;
  className?: string;
}) {
  const percent = total > 0 ? Math.min(100, Math.max(0, (value / total) * 100)) : 0;
  return (
    <div className={cn("h-1 w-full overflow-hidden bg-surface-soft", className)}>
      <div
        className="h-full transition-[width] duration-200"
        style={{
          width: `${percent}%`,
          background: accent ?? "var(--accent)",
        }}
      />
    </div>
  );
}

export function PasswordStrength({ value }: { value: string }) {
  const checks = [
    value.length >= 12,
    /[a-z]/.test(value) && /[A-Z]/.test(value),
    /[0-9]/.test(value),
    /[^a-zA-Z0-9]/.test(value),
  ];
  const score = checks.filter(Boolean).length;
  const labels = ["Very weak", "Weak", "Fair", "Good", "Strong"];
  const colors = ["#fb7185", "#fb7185", "#fbbf24", "#34d399", "#2dd4bf"];

  return (
    <div className="space-y-1.5">
      <div className="flex gap-1">
        {[0, 1, 2, 3].map((index) => (
          <span
            key={index}
            className="h-1 flex-1 transition-colors"
            style={{
              background:
                index < score ? colors[score] : "rgba(148, 163, 184, 0.16)",
            }}
          />
        ))}
      </div>
      <div className="flex items-center justify-between font-mono text-[10px] text-slate-500">
        <span>{labels[score]}</span>
        <span>{value.length} chars</span>
      </div>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-4 px-6 py-20 text-center">
      <div className="relative flex h-20 w-20 items-center justify-center border border-line bg-surface">
        <div className="absolute inset-0 opacity-40 [background-image:radial-gradient(circle_at_center,var(--accent)_0.5px,transparent_0.5px)] [background-size:8px_8px]" />
        <div className="relative text-accent">{icon}</div>
      </div>
      <div>
        <h3 className="font-display text-lg font-semibold text-slate-100">{title}</h3>
        <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-slate-500">{description}</p>
      </div>
      {action}
    </div>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="block space-y-1.5">
      <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-slate-500">
        {label}
      </span>
      {children}
      {hint ? <span className="block text-[10px] leading-relaxed text-slate-600">{hint}</span> : null}
    </label>
  );
}

export const inputClass =
  "w-full border border-line bg-surface-soft px-3 py-2 text-sm text-slate-100 placeholder:text-slate-600 focus:border-accent/60 focus:outline-none";

export const primaryButtonClass =
  "inline-flex items-center justify-center gap-2 border border-accent/40 bg-accent/10 px-3 py-2 text-xs font-medium text-accent transition hover:bg-accent/20 disabled:cursor-not-allowed disabled:opacity-40";

export const secondaryButtonClass =
  "inline-flex items-center justify-center gap-2 border border-line bg-surface px-3 py-2 text-xs text-slate-300 transition hover:border-line-strong hover:text-white disabled:cursor-not-allowed disabled:opacity-40";

export const dangerButtonClass =
  "inline-flex items-center justify-center gap-2 border border-danger/40 bg-danger/10 px-3 py-2 text-xs font-medium text-danger transition hover:bg-danger/20 disabled:cursor-not-allowed disabled:opacity-40";
