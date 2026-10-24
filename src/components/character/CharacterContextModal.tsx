"use client";

import { useEffect, useMemo, useState } from "react";
import { Braces, ChevronRight, Loader2, TriangleAlert, X } from "lucide-react";

import { useFocusTrap } from "@/components/admin/admin-ui";
import { cn } from "@/lib/ui";

export type CharacterContextComponent = {
  id: string;
  label: string;
  text: string;
  chars: number;
  approxTokens: number;
};

export type CharacterContextResponse = {
  path?: string;
  name?: string;
  spec?: string;
  specVersion?: string;
  components?: CharacterContextComponent[];
  totalChars?: number;
  approxTokens?: number;
  preview?: string;
  error?: string;
};

function formatNumber(value: number): string {
  return value.toLocaleString("en-US");
}

/**
 * Read-only view of the character-specific prompt context the runtime builds
 * for an agent session. Fetching lives here (not in the rail) so the modal can
 * show its own loading/error state without blocking the section list.
 */
export function CharacterContextModal({
  sessionId,
  filePath,
  onClose,
}: {
  sessionId: string;
  filePath: string;
  onClose: () => void;
}) {
  const dialogRef = useFocusTrap<HTMLDivElement>(true);
  const [data, setData] = useState<CharacterContextResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(
          `/api/agent/sessions/${sessionId}/character/context?path=${encodeURIComponent(filePath)}`,
          { signal: controller.signal },
        );
        const body = (await res.json().catch(() => ({}))) as CharacterContextResponse;
        if (!active) return;
        if (!res.ok) throw new Error(body.error ?? "Failed to build prompt context.");
        setData(body);
      } catch (err) {
        if (!active || controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Failed to build prompt context.");
      } finally {
        if (active) setLoading(false);
      }
    }

    void load();
    return () => {
      active = false;
      controller.abort();
    };
  }, [sessionId, filePath]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const components = useMemo(
    () => (Array.isArray(data?.components) ? data.components : []),
    [data],
  );
  const totalTokens =
    data?.approxTokens ?? components.reduce((total, c) => total + c.approxTokens, 0);
  const totalChars =
    data?.totalChars ?? components.reduce((total, c) => total + c.chars, 0);
  const maxTokens = Math.max(1, ...components.map((c) => c.approxTokens));

  return (
    <div
      className="animate-overlay-in fixed inset-0 z-[60] flex items-center justify-center bg-background/85 p-2 backdrop-blur-sm sm:p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Character prompt context"
        className="animate-drawer-in flex h-[88vh] w-full max-w-3xl flex-col overflow-hidden border border-line-strong bg-surface sm:h-auto sm:max-h-[88vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-line px-4 py-2.5">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Braces className="h-3.5 w-3.5 shrink-0 text-agent" />
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-agent">
                Prompt context
              </span>
            </div>
            <div className="mt-0.5 truncate font-mono text-[10px] text-slate-500">
              {data?.name ? `${data.name} · ` : ""}
              {filePath}
            </div>
          </div>
          <button
            onClick={onClose}
            className="shrink-0 border border-line bg-surface-soft p-1.5 text-slate-400 transition hover:text-white"
            aria-label="Close prompt context"
          >
            <X className="mt-px h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          <p className="border border-line bg-surface-soft/60 px-3 py-2 font-mono text-[10px] leading-relaxed text-slate-400">
            This is the character-specific context. The base agent prompt is added by the
            runtime.
          </p>

          {loading && (
            <div className="flex items-center justify-center gap-2 py-10 font-mono text-[11px] text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" />
              Building context…
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="mt-3 flex items-start gap-2 border border-danger/40 bg-danger/10 px-3 py-2 font-mono text-xs text-danger"
            >
              <TriangleAlert className="mt-px h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1">{error}</span>
            </div>
          )}

          {!loading && !error && data && (
            <>
              <div className="mt-3 flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-line pb-2">
                <span className="font-mono text-[10px] uppercase tracking-wide text-slate-500">
                  Total
                </span>
                <span className="font-mono text-sm font-semibold text-white">
                  ~{formatNumber(totalTokens)} tokens
                </span>
                <span className="font-mono text-[10px] text-slate-600">
                  {formatNumber(totalChars)} chars · {components.length} component
                  {components.length === 1 ? "" : "s"}
                </span>
                {data.spec && (
                  <span className="ml-auto font-mono text-[10px] text-slate-600">
                    {data.spec}
                    {data.specVersion ? ` ${data.specVersion}` : ""}
                  </span>
                )}
              </div>

              {components.length === 0 && (
                <div className="py-8 text-center font-mono text-[11px] text-slate-600">
                  No character-specific components were produced for this card.
                </div>
              )}

              <div className="mt-2 divide-y divide-line">
                {components.map((component) => {
                  const open = expandedId === component.id;
                  const pct = Math.max(1, Math.round((component.approxTokens / maxTokens) * 100));
                  return (
                    <div key={component.id} className="py-2">
                      <button
                        onClick={() => setExpandedId(open ? null : component.id)}
                        aria-expanded={open}
                        className="flex w-full items-center gap-2 text-left"
                      >
                        <ChevronRight
                          className={cn(
                            "h-3.5 w-3.5 shrink-0 text-slate-500 transition",
                            open && "rotate-90",
                          )}
                        />
                        <span className="min-w-0 flex-1 truncate text-xs font-medium text-slate-100">
                          {component.label}
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-slate-500">
                          {formatNumber(component.chars)} chars
                        </span>
                        <span className="w-16 shrink-0 text-right font-mono text-[10px] text-slate-400">
                          ~{formatNumber(component.approxTokens)} tok
                        </span>
                      </button>
                      <div className="mt-1.5 flex items-center gap-2 pl-5">
                        <div className="h-1 flex-1 overflow-hidden bg-surface-soft">
                          <div
                            className="h-full bg-agent/70"
                            style={{ width: `${pct}%` }}
                            aria-hidden="true"
                          />
                        </div>
                        <span className="w-8 shrink-0 text-right font-mono text-[9px] text-slate-600">
                          {pct}%
                        </span>
                      </div>
                      {open && (
                        <pre className="mt-2 max-h-64 overflow-auto border border-line bg-background px-2.5 py-2 font-mono text-[11px] leading-relaxed text-slate-300">
                          {component.text || "(empty)"}
                        </pre>
                      )}
                    </div>
                  );
                })}
              </div>

              {data.preview && (
                <div className="mt-3 border-t border-line pt-2">
                  <button
                    onClick={() => setPreviewOpen((v) => !v)}
                    aria-expanded={previewOpen}
                    className="flex w-full items-center gap-2 font-mono text-[10px] uppercase tracking-wide text-slate-500 transition hover:text-slate-300"
                  >
                    <ChevronRight
                      className={cn("h-3.5 w-3.5 transition", previewOpen && "rotate-90")}
                    />
                    Full context preview
                  </button>
                  {previewOpen && (
                    <pre className="mt-2 max-h-72 overflow-auto border border-line bg-background px-2.5 py-2 font-mono text-[11px] leading-relaxed text-slate-300">
                      {data.preview}
                    </pre>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
