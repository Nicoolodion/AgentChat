"use client";

import { useState } from "react";
import { Plus, RefreshCw, Save, Trash2 } from "lucide-react";

import { cn } from "@/lib/ui";

import {
  AdminCard,
  AdminButton,
  Badge,
  StatusLine,
  Toggle,
  adminInputClass,
  adminLabelClass,
  adminFetch,
} from "./admin-ui";

type AdminProviderView = {
  id: string;
  displayName: string;
  baseUrl: string;
  prefix: string;
  type: string;
  format: "openai" | "anthropic";
  modelFormats: Record<string, "openai" | "anthropic">;
  apiKeyEnv: string;
  headers: Record<string, string>;
  enabled: boolean;
  adminOnly: boolean;
  hasApiKey: boolean;
  active: boolean;
};

type HeaderRow = { key: string; value: string };

type ProviderRow = {
  key: string;
  /** Original provider id (empty for a new row); used to preserve the key on rename. */
  originalId: string;
  id: string;
  displayName: string;
  baseUrl: string;
  prefix: string;
  type: string;
  format: "openai" | "anthropic";
  modelFormats: string;
  apiKeyEnv: string;
  apiKeyInput: string;
  clearKey: boolean;
  hasApiKey: boolean;
  active: boolean;
  enabled: boolean;
  adminOnly: boolean;
  headers: HeaderRow[];
  testing?: boolean;
  test?: { status: "ok" | "error"; message: string };
};

function formatsToText(formats: Record<string, "openai" | "anthropic">): string {
  return Object.entries(formats)
    .map(([pattern, format]) => `${pattern}=${format}`)
    .join("\n");
}

/** Parse `pattern=format` lines. Throws a user-facing message on bad input. */
function textToFormats(text: string): Record<string, "openai" | "anthropic"> {
  const out: Record<string, "openai" | "anthropic"> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.lastIndexOf("=");
    if (separator <= 0) {
      throw new Error(`Model format override "${line}" must look like pattern=openai or pattern=anthropic.`);
    }
    const pattern = line.slice(0, separator).trim();
    const format = line.slice(separator + 1).trim().toLowerCase();
    if (format !== "openai" && format !== "anthropic") {
      throw new Error(`Model format override "${line}" must use "openai" or "anthropic".`);
    }
    out[pattern] = format;
  }
  return out;
}

let rowCounter = 0;
function nextKey(): string {
  rowCounter += 1;
  return `provider-row-${rowCounter}`;
}

function toRows(providers: AdminProviderView[]): ProviderRow[] {
  return providers.map((provider) => ({
    key: nextKey(),
    originalId: provider.id,
    id: provider.id,
    displayName: provider.displayName,
    baseUrl: provider.baseUrl,
    prefix: provider.prefix,
    type: provider.type,
    format: provider.format,
    modelFormats: formatsToText(provider.modelFormats),
    apiKeyEnv: provider.apiKeyEnv,
    apiKeyInput: "",
    clearKey: false,
    hasApiKey: provider.hasApiKey,
    active: provider.active,
    enabled: provider.enabled !== false,
    adminOnly: provider.adminOnly,
    headers: Object.entries(provider.headers).map(([key, value]) => ({ key, value })),
  }));
}

function blankRow(): ProviderRow {
  return {
    key: nextKey(),
    originalId: "",
    id: "",
    displayName: "",
    baseUrl: "",
    prefix: "",
    type: "",
    format: "openai",
    modelFormats: "",
    apiKeyEnv: "",
    apiKeyInput: "",
    clearKey: false,
    hasApiKey: false,
    active: false,
    enabled: true,
    adminOnly: false,
    headers: [],
  };
}

export function ProvidersPanel({
  providers,
  onSaved,
}: {
  providers: AdminProviderView[];
  onSaved: (providers: AdminProviderView[]) => void;
}) {
  const [rows, setRows] = useState<ProviderRow[]>(() => toRows(providers));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const update = (key: string, patch: Partial<ProviderRow>) => {
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
    setDirty(true);
    setError(null);
    setNotice(null);
  };

  const updateHeader = (key: string, index: number, patch: Partial<HeaderRow>) => {
    setRows((current) =>
      current.map((row) =>
        row.key === key
          ? { ...row, headers: row.headers.map((h, i) => (i === index ? { ...h, ...patch } : h)) }
          : row,
      ),
    );
    setDirty(true);
  };

  const save = async () => {
    for (const row of rows) {
      if (!row.id.trim()) {
        setError("Every provider needs an id.");
        return;
      }
      if (!row.baseUrl.trim()) {
        setError(`Provider "${row.id || "?"}" needs a base URL.`);
        return;
      }
      try {
        new URL(row.baseUrl.trim());
      } catch {
        setError(`Provider "${row.id}" has an invalid base URL.`);
        return;
      }
    }

    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const payload = {
        providers: rows.map((row) => ({
          id: row.id.trim(),
          originalId: row.originalId.trim() || undefined,
          displayName: row.displayName.trim() || row.id.trim(),
          baseUrl: row.baseUrl.trim(),
          prefix: row.prefix.trim() || undefined,
          type: row.type.trim() || undefined,
          format: row.format,
          modelFormats: textToFormats(row.modelFormats),
          apiKeyEnv: row.apiKeyEnv.trim() || undefined,
          headers: Object.fromEntries(
            row.headers
              .filter((h) => h.key.trim() && h.value.trim())
              .map((h) => [h.key.trim(), h.value.trim()]),
          ),
          enabled: row.enabled,
          adminOnly: row.adminOnly,
          ...(row.clearKey ? { apiKey: null } : row.apiKeyInput ? { apiKey: row.apiKeyInput } : {}),
        })),
      };
      const result = await adminFetch<{ ok: boolean; providers: AdminProviderView[] }>(
        "/api/admin/providers",
        { method: "PUT", body: JSON.stringify(payload) },
      );
      setRows(toRows(result.providers));
      onSaved(result.providers);
      setDirty(false);
      setNotice("Providers saved. New models are live immediately.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save providers.");
    } finally {
      setSaving(false);
    }
  };

  const test = async (row: ProviderRow) => {
    update(row.key, { testing: true, test: undefined });
    try {
      const payload = {
        providerId: row.id.trim() || undefined,
        baseUrl: row.baseUrl.trim(),
        apiKey: row.apiKeyInput || undefined,
        apiKeyEnv: row.apiKeyEnv.trim() || undefined,
        type: row.type.trim() || undefined,
        format: row.format,
        headers: Object.fromEntries(
          row.headers
            .filter((h) => h.key.trim() && h.value.trim())
            .map((h) => [h.key.trim(), h.value.trim()]),
        ),
      };
      const result = await adminFetch<{ ok: boolean; modelCount?: number; sample?: string[]; error?: string }>(
        "/api/admin/providers/test",
        { method: "POST", body: JSON.stringify(payload) },
      );
      update(row.key, {
        testing: false,
        test: result.ok
          ? {
              status: "ok",
              message: `Connected — ${result.modelCount ?? 0} models${result.sample?.length ? `: ${result.sample.slice(0, 3).join(", ")}…` : ""}`,
            }
          : { status: "error", message: result.error ?? "Connection failed." },
      });
    } catch (err) {
      update(row.key, {
        testing: false,
        test: { status: "error", message: err instanceof Error ? err.message : "Connection failed." },
      });
    }
  };

  return (
    <div className="space-y-4">
      <AdminCard
        title="Providers"
        description="OpenAI chat-completions and Anthropic Messages endpoints saved to data/providers.json. Each provider can be enabled/disabled globally (for everyone including admins) and optionally restricted to the admin account. Disabling a provider hides all of its models from every model dropdown and prevents their selection for all users. Edits apply immediately — no restart."
        actions={
          <>
            <AdminButton
              onClick={() => {
                setRows((current) => [...current, blankRow()]);
                setDirty(true);
              }}
            >
              <Plus className="h-3.5 w-3.5" /> Add provider
            </AdminButton>
            <AdminButton variant="primary" onClick={() => void save()} disabled={saving || !dirty}>
              <Save className="h-3.5 w-3.5" /> {saving ? "Saving…" : "Save"}
            </AdminButton>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-[11px] text-slate-500">
            <span className="text-slate-300">Enabled</span> is global: turning it off hides the
            provider&apos;s models from all model dropdowns and rejects their selection for every
            user, including admins. <span className="text-slate-300">Admin only</span> is separate
            and only restricts visibility to non-admin users.
          </p>
          {rows.length === 0 && (
            <p className="py-6 text-center font-mono text-[11px] text-slate-600">
              No providers configured yet. Add one to enable models.
            </p>
          )}

          {rows.map((row) => (
            <div key={row.key} className="border border-line bg-surface-soft/40">
              <header className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
                <Badge tone={!row.enabled ? "danger" : row.active ? "ok" : "warn"}>
                  {!row.enabled ? "disabled" : row.active ? "active" : "no key"}
                </Badge>
                <input
                  value={row.id}
                  onChange={(event) => update(row.key, { id: event.target.value })}
                  placeholder="provider-id"
                  aria-label="Provider id"
                  spellCheck={false}
                  className={cn(adminInputClass, "h-7 w-44")}
                />
                <span className="ml-auto flex items-center gap-2">
                  <span className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.14em] text-slate-500">
                    <span>Global</span>
                    <Toggle
                      checked={row.enabled}
                      onChange={(next) => update(row.key, { enabled: next })}
                      label={`Enable ${row.id || "provider"} globally (all users including admins)`}
                    />
                    <span className={row.enabled ? "text-slate-300" : "text-warn"}>
                      {row.enabled ? "Enabled" : "Disabled"}
                    </span>
                  </span>
                  <span className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.14em] text-slate-500">
                    <Toggle
                      checked={row.adminOnly}
                      onChange={(next) => update(row.key, { adminOnly: next })}
                      label={`Restrict ${row.id || "provider"} to the admin account`}
                    />
                    <span className={row.adminOnly ? "text-warn" : "text-slate-500"}>
                      {row.adminOnly ? "Admin only" : "All users"}
                    </span>
                  </span>
                  <AdminButton
                    onClick={() => void test(row)}
                    disabled={row.testing || !row.baseUrl.trim()}
                    className="h-7"
                  >
                    <RefreshCw className={cn("h-3.5 w-3.5", row.testing && "animate-spin")} />
                    {row.testing ? "Testing…" : "Test"}
                  </AdminButton>
                  <button
                    type="button"
                    onClick={() => {
                      setRows((current) => current.filter((r) => r.key !== row.key));
                      setDirty(true);
                    }}
                    className="pressable inline-flex h-7 items-center gap-1 border border-line px-2 text-[11px] text-slate-500 transition hover:border-danger/50 hover:text-danger"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Remove
                  </button>
                </span>
              </header>

              <div className="grid gap-3 px-3 py-3 sm:grid-cols-2">
                <label className="space-y-1">
                  <span className={adminLabelClass}>Display name</span>
                  <input
                    value={row.displayName}
                    onChange={(event) => update(row.key, { displayName: event.target.value })}
                    placeholder="CommandCode"
                    className={adminInputClass}
                  />
                </label>
                <label className="space-y-1">
                  <span className={adminLabelClass}>Base URL</span>
                  <input
                    value={row.baseUrl}
                    onChange={(event) => update(row.key, { baseUrl: event.target.value })}
                    placeholder="https://api.example.com/v1"
                    spellCheck={false}
                    className={adminInputClass}
                  />
                </label>
                <label className="space-y-1">
                  <span className={adminLabelClass}>Model prefix (optional)</span>
                  <input
                    value={row.prefix}
                    onChange={(event) => update(row.key, { prefix: event.target.value })}
                    placeholder="cmd:  ·  empty = bare model ids"
                    spellCheck={false}
                    className={adminInputClass}
                  />
                  <span className="block text-[10px] text-slate-600">
                    Prefixed ids route here (prefix stripped before the API call). Only one provider may leave this empty.
                  </span>
                </label>
                <label className="space-y-1">
                  <span className={adminLabelClass}>Provider type</span>
                  <select
                    value={row.type}
                    onChange={(event) => update(row.key, { type: event.target.value })}
                    className={cn(adminInputClass, "cursor-pointer")}
                  >
                    <option value="">Plain OpenAI-compatible</option>
                    <option value="nanogpt">NanoGPT (web-search suffix, detailed catalog)</option>
                    <option value="neuralwatt">Neuralwatt (energy metrics, pricing catalog)</option>
                  </select>
                </label>

                <label className="space-y-1">
                  <span className={adminLabelClass}>Default wire format</span>
                  <select
                    value={row.format}
                    onChange={(event) =>
                      update(row.key, { format: event.target.value as "openai" | "anthropic" })
                    }
                    className={cn(adminInputClass, "cursor-pointer")}
                  >
                    <option value="openai">OpenAI chat completions</option>
                    <option value="anthropic">Anthropic Messages (/messages)</option>
                  </select>
                  <span className="block text-[10px] text-slate-600">
                    Mixed providers keep OpenAI here; models advertising <code>supported_endpoints: [&quot;/messages&quot;]</code> are
                    detected automatically.
                  </span>
                </label>

                <label className="space-y-1 sm:col-span-2">
                  <span className={adminLabelClass}>Per-model format overrides (optional)</span>
                  <textarea
                    value={row.modelFormats}
                    onChange={(event) => update(row.key, { modelFormats: event.target.value })}
                    placeholder={"claude-*=anthropic\ndeepseek/*=openai"}
                    spellCheck={false}
                    rows={2}
                    className={cn(adminInputClass, "h-auto py-1 font-mono")}
                  />
                  <span className="block text-[10px] text-slate-600">
                    One <code>pattern=openai|anthropic</code> per line. Keys are provider-stripped model ids or globs
                    (<code>*</code>/<code>?</code>) and override catalog metadata.
                  </span>
                </label>

                <label className="space-y-1">
                  <span className={adminLabelClass}>API key</span>
                  <input
                    type="password"
                    value={row.apiKeyInput}
                    onChange={(event) => update(row.key, { apiKeyInput: event.target.value, clearKey: false })}
                    placeholder={row.hasApiKey ? "•••••••• stored — type to replace" : "sk-…"}
                    spellCheck={false}
                    autoComplete="new-password"
                    className={adminInputClass}
                  />
                  <span className="flex items-center gap-2 text-[10px] text-slate-600">
                    {row.hasApiKey && !row.clearKey ? (
                      <button
                        type="button"
                        onClick={() => update(row.key, { clearKey: true, apiKeyInput: "" })}
                        className="text-danger/80 transition hover:text-danger"
                      >
                        Remove stored key
                      </button>
                    ) : null}
                    {row.clearKey ? <span className="text-danger">Key will be removed on save.</span> : null}
                  </span>
                </label>
                <label className="space-y-1">
                  <span className={adminLabelClass}>API key env var (optional)</span>
                  <input
                    value={row.apiKeyEnv}
                    onChange={(event) => update(row.key, { apiKeyEnv: event.target.value })}
                    placeholder="MY_PROVIDER_API_KEY"
                    spellCheck={false}
                    className={adminInputClass}
                  />
                  <span className="block text-[10px] text-slate-600">
                    Takes precedence over the key above; the value is read from the container environment.
                  </span>
                </label>
              </div>

              <div className="border-t border-line px-3 py-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className={adminLabelClass}>Extra headers</span>
                  <button
                    type="button"
                    onClick={() =>
                      update(row.key, { headers: [...row.headers, { key: "", value: "" }] })
                    }
                    className="font-mono text-[10px] text-slate-500 transition hover:text-slate-200"
                  >
                    + add header
                  </button>
                </div>
                <div className="space-y-2">
                  {row.headers.map((header, index) => (
                    <div key={index} className="flex items-center gap-2">
                      <input
                        value={header.key}
                        onChange={(event) => updateHeader(row.key, index, { key: event.target.value })}
                        placeholder="x-header-name"
                        spellCheck={false}
                        className={cn(adminInputClass, "h-7 flex-1")}
                      />
                      <input
                        value={header.value}
                        onChange={(event) => updateHeader(row.key, index, { value: event.target.value })}
                        placeholder="value"
                        spellCheck={false}
                        className={cn(adminInputClass, "h-7 flex-1")}
                      />
                      <button
                        type="button"
                        onClick={() =>
                          update(row.key, { headers: row.headers.filter((_, i) => i !== index) })
                        }
                        className="text-slate-600 transition hover:text-danger"
                        aria-label="Remove header"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                  {row.headers.length === 0 && (
                    <p className="font-mono text-[10px] text-slate-600">none</p>
                  )}
                </div>
              </div>

              {row.test && (
                <div className="border-t border-line px-3 py-2">
                  <StatusLine tone={row.test.status === "ok" ? "ok" : "error"}>
                    {row.test.message}
                  </StatusLine>
                </div>
              )}
            </div>
          ))}

          {error && <StatusLine tone="error">{error}</StatusLine>}
          {notice && <StatusLine tone="ok">{notice}</StatusLine>}
          {dirty && !error && (
            <p className="font-mono text-[10px] text-warn">
              Unsaved changes — press Save to write data/providers.json.
            </p>
          )}
        </div>
      </AdminCard>
    </div>
  );
}
