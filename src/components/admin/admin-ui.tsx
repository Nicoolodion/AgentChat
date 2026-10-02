"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";

import { cn } from "@/lib/ui";

/** Thrown by adminFetch when the server reports the panel is locked/expired. */
export class AdminLockedError extends Error {
  constructor() {
    super("Admin panel is locked.");
    this.name = "AdminLockedError";
  }
}

// The settings shell registers a handler so any locked response (e.g. the
// 30-minute unlock expiring mid-session) drops back to the password gate.
let lockedHandler: (() => void) | null = null;

export function setAdminLockedHandler(handler: (() => void) | null): void {
  lockedHandler = handler;
}

export async function adminFetch<T>(input: string, init?: RequestInit): Promise<T> {
  const response = await fetch(input, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "ChatInterface",
      ...(init?.headers ?? {}),
    },
  });

  const json = (await response.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (response.status === 401 && json.code === "admin_locked") {
    lockedHandler?.();
    throw new AdminLockedError();
  }
  if (!response.ok) {
    throw new Error(json.error ?? `Request failed (${response.status})`);
  }
  return json as T;
}

export const adminInputClass =
  "w-full border border-line bg-surface-soft px-2.5 py-1.5 font-mono text-xs text-slate-200 outline-none transition placeholder:text-slate-600 focus:border-accent/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1";

export const adminLabelClass =
  "font-mono text-[10px] uppercase tracking-[0.14em] text-slate-500";

export function AdminCard({
  title,
  description,
  actions,
  children,
  className,
}: {
  title?: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("border border-line bg-surface", className)}>
      {(title || actions) && (
        <header className="flex flex-wrap items-start justify-between gap-2 border-b border-line px-4 py-3">
          <div className="min-w-0">
            {title && <h2 className="font-display text-sm font-semibold text-white">{title}</h2>}
            {description && <p className="mt-0.5 text-xs text-slate-500">{description}</p>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className="p-4">{children}</div>
    </section>
  );
}

type ButtonVariant = "default" | "primary" | "danger" | "ghost";

export function AdminButton({
  variant = "default",
  className,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
  const styles: Record<ButtonVariant, string> = {
    default:
      "border-line bg-surface-soft text-slate-300 hover:border-line-strong hover:text-white",
    primary: "border-accent/50 bg-accent/10 text-accent hover:bg-accent/20",
    danger: "border-danger/40 bg-danger/10 text-danger hover:bg-danger/20",
    ghost: "border-transparent bg-transparent text-slate-400 hover:text-slate-200",
  };
  return (
    <button
      {...props}
      className={cn(
        "pressable inline-flex h-8 items-center justify-center gap-1.5 border px-3 text-xs transition disabled:cursor-not-allowed disabled:opacity-50",
        styles[variant],
        className,
      )}
    >
      {children}
    </button>
  );
}

export function Toggle({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "pressable relative inline-flex h-5 w-9 shrink-0 items-center border transition disabled:cursor-not-allowed disabled:opacity-50",
        checked ? "border-ok/50 bg-ok/20" : "border-line-strong bg-surface-soft",
      )}
    >
      <span
        className={cn(
          "absolute top-0.5 h-3.5 w-3.5 transition",
          checked ? "left-[18px] bg-ok" : "left-0.5 bg-slate-500",
        )}
      />
    </button>
  );
}

type BadgeTone = "neutral" | "accent" | "ok" | "warn" | "danger" | "agent";

export function Badge({ tone = "neutral", children }: { tone?: BadgeTone; children: ReactNode }) {
  const tones: Record<BadgeTone, string> = {
    neutral: "border-line-strong text-slate-400",
    accent: "border-accent/40 text-accent",
    ok: "border-ok/40 text-ok",
    warn: "border-warn/40 text-warn",
    danger: "border-danger/40 text-danger",
    agent: "border-agent/40 text-agent",
  };
  return (
    <span
      className={cn(
        "inline-flex items-center border px-1.5 py-px font-mono text-[9px] font-semibold uppercase tracking-wide",
        tones[tone],
      )}
    >
      {children}
    </span>
  );
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Minimal focus trap for modal dialogs. While `open` is true it focuses the
 * dialog (or its first focusable child) on open, keeps Tab / Shift+Tab cycling
 * within the dialog, and restores focus to the previously focused element on
 * close. No external dependency.
 */
export function useFocusTrap<T extends HTMLElement>(open: boolean): React.RefObject<T | null> {
  const containerRef = useRef<T | null>(null);

  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    if (!container) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;

    const getFocusables = () =>
      Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => el.getClientRects().length > 0,
      );

    const first = getFocusables()[0];
    if (container.hasAttribute("tabindex")) {
      container.focus();
    } else if (first) {
      first.focus();
    } else {
      container.setAttribute("tabindex", "-1");
      container.focus();
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const items = getFocusables();
      if (items.length === 0) {
        event.preventDefault();
        container.focus();
        return;
      }
      const firstEl = items[0]!;
      const lastEl = items[items.length - 1]!;
      const active = document.activeElement;
      const outside = !container.contains(active);
      if (event.shiftKey) {
        if (outside || active === firstEl || active === container) {
          event.preventDefault();
          lastEl.focus();
        }
      } else if (outside || active === lastEl || active === container) {
        event.preventDefault();
        firstEl.focus();
      }
    };

    container.addEventListener("keydown", onKeyDown);
    return () => {
      container.removeEventListener("keydown", onKeyDown);
      previouslyFocused?.focus();
    };
  }, [open]);

  return containerRef;
}

export function ConfirmModal({
  open,
  title,
  children,
  confirmLabel,
  confirmDisabled,
  confirmVariant = "danger",
  busy,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  confirmDisabled?: boolean;
  confirmVariant?: ButtonVariant;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const panelRef = useFocusTrap<HTMLDivElement>(open);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="animate-overlay-in fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onMouseDown={(event) => {
        if (!panelRef.current?.contains(event.target as Node)) onClose();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="animate-rise-in w-full max-w-md border border-line-strong bg-surface shadow-2xl shadow-black/50 outline-none"
      >
        <header className="flex items-center justify-between border-b border-line px-4 py-3">
          <h3 className="font-display text-sm font-semibold text-white">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-500 transition hover:text-slate-200"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </header>
        <div className="space-y-3 px-4 py-4 text-xs text-slate-400">{children}</div>
        <footer className="flex justify-end gap-2 border-t border-line px-4 py-3">
          <AdminButton onClick={onClose} disabled={busy}>
            Cancel
          </AdminButton>
          <AdminButton variant={confirmVariant} onClick={onConfirm} disabled={confirmDisabled || busy}>
            {busy ? "Working…" : confirmLabel}
          </AdminButton>
        </footer>
      </div>
    </div>
  );
}

/** Small inline error/success banner. */
export function StatusLine({ tone, children }: { tone: "error" | "ok"; children: ReactNode }) {
  return (
    <p
      className={cn(
        "border px-2.5 py-1.5 text-xs",
        tone === "error"
          ? "border-danger/40 bg-danger/10 text-danger"
          : "border-ok/40 bg-ok/10 text-ok",
      )}
    >
      {children}
    </p>
  );
}
