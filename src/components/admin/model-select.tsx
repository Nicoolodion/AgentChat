"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Search, X } from "lucide-react";

import { cn } from "@/lib/ui";

import { adminFetch, adminInputClass } from "./admin-ui";

type ModelInfo = {
  id: string;
  displayName: string;
  source?: string;
  contextLength?: number;
  supportsVision?: boolean;
};

type ProviderMeta = { id: string; displayName: string; isDefault: boolean };

function formatContext(length?: number): string {
  if (!length) return "";
  if (length >= 1_000_000) return `${(length / 1_000_000).toFixed(length % 1_000_000 === 0 ? 0 : 1)}M`;
  return `${Math.round(length / 1000)}k`;
}

/**
 * Searchable model picker backed by the existing /api/models catalog. Free
 * text is accepted (Enter) so a model id can still be configured when its
 * provider is offline or the model is not listed.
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
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [providers, setProviders] = useState<ProviderMeta[]>([]);
  const [loading, setLoading] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const listboxId = useId();

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      setLoading(true);
      adminFetch<{ models: ModelInfo[]; providers: ProviderMeta[] }>(
        `/api/models?search=${encodeURIComponent(query.trim())}`,
      )
        .then((data) => {
          if (cancelled) return;
          setModels(data.models ?? []);
          setProviders(data.providers ?? []);
        })
        .catch(() => {
          if (!cancelled) setModels([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query]);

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

  const providerLabel = (source?: string) =>
    providers.find((p) => p.id === source)?.displayName ?? source ?? "";

  const typed = query.trim();
  const typedIsListed = models.some((m) => m.id === typed);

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
                onChange(typed);
                setOpen(false);
                setQuery("");
              } else if (models.length > 0) {
                onChange(models[0].id);
                setOpen(false);
                setQuery("");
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
          className="animate-menu-in absolute z-40 mt-1 max-h-72 w-full overflow-y-auto border border-line-strong bg-surface shadow-2xl shadow-black/50"
        >
          {loading && (
            <div className="flex items-center gap-2 px-3 py-2 font-mono text-[10px] text-slate-500">
              <Search className="h-3 w-3 animate-pulse" /> searching models…
            </div>
          )}

          {!loading && typed && !typedIsListed && (
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                onChange(typed);
                setOpen(false);
                setQuery("");
              }}
              className="flex w-full items-center gap-2 border-b border-line px-3 py-2 text-left transition hover:bg-surface-soft"
            >
              <ChevronDown className="h-3 w-3 -rotate-90 text-accent" />
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-200">
                Use “{typed}”
              </span>
              <span className="font-mono text-[9px] uppercase tracking-wide text-slate-500">custom id</span>
            </button>
          )}

          {!loading && models.length === 0 && !typed && (
            <div className="px-3 py-3 text-center font-mono text-[10px] text-slate-600">
              {emptyHint ?? "no models found — type an id to use it directly"}
            </div>
          )}

          {models.map((model) => (
            <button
              key={model.id}
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                onChange(model.id);
                setOpen(false);
                setQuery("");
              }}
              className={cn(
                "flex w-full flex-col gap-0.5 px-3 py-1.5 text-left transition hover:bg-surface-soft",
                model.id === value && "bg-accent/10",
              )}
            >
              <span className="truncate font-mono text-[11px] text-slate-200">{model.id}</span>
              <span className="flex items-center gap-2 font-mono text-[9px] text-slate-500">
                {model.source && <span className="uppercase tracking-wide text-slate-400">{providerLabel(model.source)}</span>}
                {model.contextLength ? <span>{formatContext(model.contextLength)} ctx</span> : null}
                {model.supportsVision ? <span>vision</span> : null}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
