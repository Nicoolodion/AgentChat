"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronDown, RefreshCw, Search, X } from "lucide-react";

import { filterModelsByQuery } from "@/lib/model-search";
import { cn } from "@/lib/ui";

import { adminFetch, adminInputClass } from "./admin-ui";

type ModelInfo = {
  id: string;
  displayName: string;
  provider?: string;
  source?: string;
  contextLength?: number;
  supportsVision?: boolean;
};

type ProviderMeta = { id: string; displayName: string; isDefault: boolean };

type Catalog = {
  models: ModelInfo[];
  providers: ProviderMeta[];
  ts: number;
};

// The six model selects on the settings page share one catalog. It is fetched
// once per TTL (instead of per keystroke) and filtered locally, which keeps
// typing instant and avoids hammering every provider's /models endpoint.
let catalogCache: Catalog | null = null;
const CATALOG_TTL_MS = 60_000;
/** Cap rendered rows; huge provider catalogs stay fast and are narrowed by typing. */
const MAX_VISIBLE_RESULTS = 80;

/** Drop the shared catalog (e.g. after the provider list is edited). */
export function invalidateModelSelectCache(): void {
  catalogCache = null;
}

function formatContext(length?: number): string {
  if (!length) return "";
  if (length >= 1_000_000) return `${(length / 1_000_000).toFixed(length % 1_000_000 === 0 ? 0 : 1)}M`;
  return `${Math.round(length / 1000)}k`;
}

/**
 * Searchable model picker backed by the existing /api/models catalog. Free
 * text is accepted (Enter) so a model id can still be configured when its
 * provider is offline or the model is not listed. All whitespace-separated
 * terms must match (any order) against id, display name, or provider.
 */
export function ModelSelect({
  id,
  value,
  onChange,
  placeholder,
  disabled,
  emptyHint,
}: {
  id?: string;
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  disabled?: boolean;
  emptyHint?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [catalog, setCatalog] = useState<Catalog | null>(() => catalogCache);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const requestRef = useRef(0);
  const listboxId = useId();

  const loadCatalog = useCallback(async (force = false) => {
    if (!force && catalogCache && Date.now() - catalogCache.ts < CATALOG_TTL_MS) {
      setCatalog(catalogCache);
      setError(null);
      return;
    }
    const requestId = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await adminFetch<{ models: ModelInfo[]; providers: ProviderMeta[] }>(
        "/api/models",
      );
      if (requestRef.current !== requestId) return;
      const next: Catalog = {
        models: data.models ?? [],
        providers: data.providers ?? [],
        ts: Date.now(),
      };
      catalogCache = next;
      setCatalog(next);
    } catch (err) {
      if (requestRef.current !== requestId) return;
      setError(err instanceof Error ? err.message : "Could not load the model catalog.");
    } finally {
      if (requestRef.current === requestId) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
        setQuery("");
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    return () => window.removeEventListener("mousedown", onMouseDown);
  }, [open]);

  const providerLabel = useCallback(
    (source?: string) => catalog?.providers.find((p) => p.id === source)?.displayName ?? source ?? "",
    [catalog],
  );

  // Shared matcher with the server filter: every whitespace-separated term
  // must match (any order) against id, display name, provider, or source.
  const filtered = useMemo(
    () => filterModelsByQuery(catalog?.models ?? [], query),
    [catalog, query],
  );

  const visible = useMemo(() => filtered.slice(0, MAX_VISIBLE_RESULTS), [filtered]);

  const typed = query.trim();
  const typedIsListed = (catalog?.models ?? []).some((m) => m.id === typed);
  const searching = loading && visible.length > 0;

  const closeAndSelect = (next: string) => {
    onChange(next);
    setOpen(false);
    setQuery("");
  };

  return (
    <div ref={containerRef} className="relative">
      <div className="relative">
        <input
          id={id}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-autocomplete="list"
          value={open ? query : value}
          onFocus={() => {
            setOpen(true);
            setQuery("");
            void loadCatalog();
          }}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setOpen(false);
              setQuery("");
            }
            if (event.key === "Enter") {
              event.preventDefault();
              if (typed && !typedIsListed) {
                closeAndSelect(typed);
              } else if (filtered.length > 0) {
                closeAndSelect(filtered[0].id);
              }
            }
          }}
          placeholder={placeholder}
          disabled={disabled}
          spellCheck={false}
          autoComplete="off"
          className={cn(adminInputClass, value && "pr-8")}
        />
        {value && !disabled && (
          <button
            type="button"
            onClick={() => {
              onChange("");
              setQuery("");
            }}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 text-slate-500 transition hover:text-slate-200"
            aria-label="Clear model"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {open && (
        <div
          id={listboxId}
          role="listbox"
          className="animate-menu-in absolute z-40 mt-1 w-full border border-line-strong bg-surface shadow-2xl shadow-black/50"
        >
          <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-1.5">
            <span className="font-mono text-[9px] uppercase tracking-wide text-slate-500">
              {loading && !catalog
                ? "loading catalog…"
                : `${filtered.length} model${filtered.length === 1 ? "" : "s"}`}
              {searching ? " · refreshing…" : ""}
            </span>
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void loadCatalog(true)}
              disabled={loading}
              className="inline-flex items-center gap-1 font-mono text-[9px] uppercase tracking-wide text-slate-500 transition hover:text-slate-200 disabled:opacity-50"
              aria-label="Refresh model catalog"
            >
              <RefreshCw className={cn("h-3 w-3", loading && "animate-spin")} /> refresh
            </button>
          </div>

          <div className="max-h-72 overflow-y-auto">
            {error && (
              <div className="space-y-2 px-3 py-3">
                <p className="border border-danger/40 bg-danger/10 px-2 py-1.5 text-[11px] text-danger">
                  {error}
                </p>
                <button
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => void loadCatalog(true)}
                  className="font-mono text-[10px] text-accent transition hover:text-white"
                >
                  retry
                </button>
              </div>
            )}

            {!error && loading && !catalog && (
              <div className="flex items-center gap-2 px-3 py-2 font-mono text-[10px] text-slate-500">
                <Search className="h-3 w-3 animate-pulse" /> loading model catalog…
              </div>
            )}

            {!error && typed && !typedIsListed && (
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => closeAndSelect(typed)}
                className="flex w-full items-center gap-2 border-b border-line px-3 py-2 text-left transition hover:bg-surface-soft"
              >
                <ChevronDown className="h-3 w-3 -rotate-90 text-accent" />
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-200">
                  Use “{typed}”
                </span>
                <span className="font-mono text-[9px] uppercase tracking-wide text-slate-500">
                  custom id
                </span>
              </button>
            )}

            {!error && !loading && filtered.length === 0 && (
              <div className="px-3 py-3 text-center font-mono text-[10px] text-slate-600">
                {typed
                  ? "no models match — press Enter to use it as a custom id"
                  : (emptyHint ?? "no models found — type an id to use it directly")}
              </div>
            )}

            {visible.map((model) => (
              <button
                key={model.id}
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => closeAndSelect(model.id)}
                className={cn(
                  "flex w-full flex-col gap-0.5 px-3 py-1.5 text-left transition hover:bg-surface-soft",
                  model.id === value && "bg-accent/10",
                )}
              >
                <span className="truncate font-mono text-[11px] text-slate-200">{model.id}</span>
                <span className="flex items-center gap-2 font-mono text-[9px] text-slate-500">
                  {model.source && (
                    <span className="uppercase tracking-wide text-slate-400">
                      {providerLabel(model.source)}
                    </span>
                  )}
                  {model.contextLength ? <span>{formatContext(model.contextLength)} ctx</span> : null}
                  {model.supportsVision ? <span>vision</span> : null}
                </span>
              </button>
            ))}

            {filtered.length > visible.length && (
              <div className="px-3 py-2 text-center font-mono text-[9px] text-slate-600">
                showing first {visible.length} of {filtered.length} — keep typing to narrow
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
