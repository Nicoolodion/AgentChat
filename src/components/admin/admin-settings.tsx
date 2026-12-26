"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  CircleCheck,
  CircleX,
  Database,
  Eye,
  EyeOff,
  FolderLock,
  Globe,
  KeyRound,
  Lock,
  Save,
  MonitorSmartphone,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Users,
  Wrench,
  Zap,
} from "lucide-react";

import type { NativeSettings } from "@native-protocol";
import type { NativeAdminDevice, NativeAdminUsage } from "@/lib/native/admin-usage";
import type { AppAttachmentSettings, AppModelSettings } from "@/lib/app-settings";
import { cn } from "@/lib/ui";

import {
  AdminButton,
  AdminCard,
  Badge,
  StatusLine,
  Toggle,
  adminInputClass,
  adminFetch,
  setAdminLockedHandler,
} from "./admin-ui";
import { ModelsPanel } from "./models-panel";
import { invalidateModelSelectCache } from "./model-select";
import { ProvidersPanel } from "./providers-panel";
import { UsersPanel } from "./users-panel";
import { FilespacePanel } from "./filespace-panel";
import { DesktopPanel } from "./desktop-panel";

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

type SettingsResponse = {
  registrationEnabled: boolean;
  models: AppModelSettings;
  attachments: AppAttachmentSettings;
  native: NativeSettings;
  nativeUsage: NativeAdminUsage | null;
  nativeDevices: NativeAdminDevice[];
  providers: AdminProviderView[];
  system: {
    version: string;
    protocolVersion?: number;
    authRequired: boolean;
    agentEnabled: boolean;
    mailOutbound: boolean;
    mailInbound: boolean;
    ntfy: boolean;
    matrix: boolean;
    searxng: boolean;
    dataDir: string;
  };
};

type Tab = "general" | "providers" | "models" | "desktop" | "users" | "filespace";

const TABS: Array<{ id: Tab; label: string; icon: typeof SlidersHorizontal }> = [
  { id: "general", label: "General", icon: SlidersHorizontal },
  { id: "providers", label: "Providers", icon: Server },
  { id: "models", label: "Models", icon: Zap },
  { id: "desktop", label: "Desktop app", icon: MonitorSmartphone },
  { id: "users", label: "Users", icon: Users },
  { id: "filespace", label: "Filespace", icon: FolderLock },
];

function SystemFlag({ label, ok, hint }: { label: string; ok: boolean; hint?: string }) {
  return (
    <div className="flex items-center justify-between gap-3 border border-line bg-surface-soft/40 px-3 py-2">
      <div className="min-w-0">
        <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-slate-500">{label}</div>
        {hint && <div className="mt-0.5 truncate text-[10px] text-slate-600">{hint}</div>}
      </div>
      {ok ? (
        <CircleCheck className="h-4 w-4 shrink-0 text-ok" />
      ) : (
        <CircleX className="h-4 w-4 shrink-0 text-slate-600" />
      )}
    </div>
  );
}

function AttachmentBudgetCard({
  attachments,
  registrationEnabled,
  models,
  onSaved,
}: {
  attachments: AppAttachmentSettings;
  registrationEnabled: boolean;
  models: AppModelSettings;
  onSaved: (attachments: AppAttachmentSettings) => void;
}) {
  const [draft, setDraft] = useState(String(attachments.maxTotalChars));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const parsed = Number(draft);
  const valid =
    draft.trim() !== "" &&
    Number.isInteger(parsed) &&
    parsed >= 0 &&
    parsed <= 20_000_000;
  const dirty = valid && parsed !== attachments.maxTotalChars;

  const save = async () => {
    if (!valid) {
      setError("Enter a whole number of characters (0 or greater).");
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const result = await adminFetch<SettingsResponse>("/api/admin/settings", {
        method: "PUT",
        body: JSON.stringify({
          registrationEnabled,
          models,
          attachments: { maxTotalChars: parsed },
        }),
      });
      onSaved(result.attachments);
      setDraft(String(result.attachments.maxTotalChars));
      setNotice(
        result.attachments.maxTotalChars === 0
          ? "Saved. Using auto (80% of model context)."
          : "Saved and applied immediately.",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save attachment budget.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <AdminCard
      title="Attachments"
      description="Controls how much extracted text from attached files is sent to the model."
      actions={
        <>
          <AdminButton
            onClick={() => {
              setDraft(String(attachments.maxTotalChars));
              setError(null);
              setNotice(null);
            }}
            disabled={!dirty || saving}
          >
            Reset
          </AdminButton>
          <AdminButton variant="primary" onClick={() => void save()} disabled={!dirty || saving}>
            <Save className="h-3.5 w-3.5" /> {saving ? "Saving…" : "Save budget"}
          </AdminButton>
        </>
      }
    >
      <div className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-1">
          <label
            htmlFor="attachment-max-total-chars"
            className="font-display text-xs font-semibold text-slate-200"
          >
            Total attachment text budget (characters)
          </label>
          <code className="font-mono text-[9px] uppercase tracking-wide text-slate-600">
            ATTACHMENT_MAX_TOTAL_TEXT_CHARS
          </code>
        </div>
        <p className="text-[11px] text-slate-500">
          Maximum total characters of extracted attachment text inlined into a single chat message.
          <span className="text-slate-400"> 0 = auto</span>: 80% of the selected model&apos;s
          context window (about 4 characters per token). No per-file text cap applies.
        </p>
        <input
          id="attachment-max-total-chars"
          type="number"
          min={0}
          step={1000}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            setError(null);
            setNotice(null);
          }}
          className={cn(adminInputClass, "max-w-xs font-mono")}
        />
        {attachments.maxTotalChars === 0 && (
          <p className="font-mono text-[10px] text-slate-600">
            currently auto (80% of model context)
          </p>
        )}
        {error && <StatusLine tone="error">{error}</StatusLine>}
        {notice && <StatusLine tone="ok">{notice}</StatusLine>}
        {!valid && draft.trim() !== "" && (
          <p className="font-mono text-[10px] text-warn">
            Enter a whole number between 0 and 20,000,000.
          </p>
        )}
      </div>
    </AdminCard>
  );
}

function UnlockGate({
  adminUsername,
  onUnlocked,
}: {
  adminUsername: string;
  onUnlocked: () => void;
}) {
  const [password, setPassword] = useState("");
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!password) return;
    setBusy(true);
    setError(null);
    try {
      await adminFetch("/api/admin/unlock", {
        method: "POST",
        body: JSON.stringify({ password }),
      });
      setPassword("");
      onUnlocked();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unlock failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="border border-line-strong bg-surface shadow-2xl shadow-black/40">
          <header className="flex items-center gap-2 border-b border-line px-5 py-4">
            <Lock className="h-4 w-4 text-accent" />
            <h1 className="font-display text-sm font-semibold text-white">Admin access</h1>
          </header>
          <form onSubmit={submit} className="space-y-4 p-5">
            <p className="text-xs leading-relaxed text-slate-400">
              Signed in as <span className="font-mono text-slate-200">{adminUsername}</span>. Enter the
              admin password to unlock the settings panel.
            </p>
            <div className="relative">
              <input
                type={visible ? "text" : "password"}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="admin password"
                autoFocus
                autoComplete="current-password"
                className={cn(adminInputClass, "pr-9")}
              />
              <button
                type="button"
                onClick={() => setVisible((current) => !current)}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 transition hover:text-slate-200"
                aria-label={visible ? "Hide password" : "Show password"}
              >
                {visible ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
            </div>
            {error && <StatusLine tone="error">{error}</StatusLine>}
            <AdminButton
              type="submit"
              variant="primary"
              disabled={busy || password.length === 0}
              className="w-full"
            >
              <KeyRound className="h-3.5 w-3.5" />
              {busy ? "Verifying…" : "Unlock panel"}
            </AdminButton>
            <Link
              href="/chat/new-chat"
              className="flex items-center justify-center gap-1.5 py-1 font-mono text-[10px] text-slate-500 transition hover:text-slate-300"
            >
              <ArrowLeft className="h-3 w-3" /> back to chat
            </Link>
          </form>
        </div>
        <p className="mt-3 text-center font-mono text-[10px] text-slate-600">
          unlock expires after 30 minutes
        </p>
      </div>
    </div>
  );
}

export function AdminSettingsPanel({
  adminUsername,
  initiallyUnlocked,
}: {
  adminUsername: string;
  initiallyUnlocked: boolean;
}) {
  const [unlocked, setUnlocked] = useState(initiallyUnlocked);
  const [tab, setTab] = useState<Tab>("general");
  const [data, setData] = useState<SettingsResponse | null>(null);
  const [loading, setLoading] = useState(initiallyUnlocked);
  const [error, setError] = useState<string | null>(null);

  const [registrationBusy, setRegistrationBusy] = useState(false);
  const [maintenanceBusy, setMaintenanceBusy] = useState(false);
  const [maintenanceNotice, setMaintenanceNotice] = useState<string | null>(null);
  const [lockBusy, setLockBusy] = useState(false);

  useEffect(() => {
    setAdminLockedHandler(() => setUnlocked(false));
    return () => setAdminLockedHandler(null);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await adminFetch<SettingsResponse>("/api/admin/settings"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load settings.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!unlocked) return;
    // Defer past the effect body so React's set-state-in-effect rule is happy.
    const timer = setTimeout(() => void load(), 0);
    return () => clearTimeout(timer);
  }, [unlocked, load]);

  const lock = async () => {
    setLockBusy(true);
    try {
      await adminFetch("/api/admin/unlock", { method: "DELETE" });
    } catch {
      // Even if the request failed, drop the local unlock state.
    } finally {
      setLockBusy(false);
      setUnlocked(false);
      setData(null);
    }
  };

  const setRegistration = async (next: boolean) => {
    if (!data) return;
    setRegistrationBusy(true);
    setError(null);
    try {
      const result = await adminFetch<SettingsResponse>("/api/admin/settings", {
        method: "PUT",
        body: JSON.stringify({
          registrationEnabled: next,
          models: data.models,
          attachments: data.attachments,
        }),
      });
      setData((current) => (current ? { ...current, ...result } : current));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update registration.");
    } finally {
      setRegistrationBusy(false);
    }
  };

  const runMaintenance = async () => {
    setMaintenanceBusy(true);
    setMaintenanceNotice(null);
    setError(null);
    try {
      const result = await adminFetch<{ sessionsRemoved: number; bucketsRemoved: number }>(
        "/api/admin/maintenance",
        { method: "POST", body: JSON.stringify({ action: "cleanup" }) },
      );
      setMaintenanceNotice(
        `Removed ${result.sessionsRemoved} expired session(s) and ${result.bucketsRemoved} rate-limit bucket(s).`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Maintenance failed.");
    } finally {
      setMaintenanceBusy(false);
    }
  };

  const systemFlags = useMemo(() => {
    if (!data) return [];
    const system = data.system;
    return [
      { label: "Auth required", ok: system.authRequired, hint: "AUTH_REQUIRED" },
      { label: "Agent sandbox", ok: system.agentEnabled, hint: "AGENT_ENABLED" },
      { label: "Web search", ok: system.searxng, hint: "SEARXNG_URL" },
      { label: "Email out", ok: system.mailOutbound, hint: "MAIL_SMTP_*" },
      { label: "Email in", ok: system.mailInbound, hint: "MAIL_INBOX_*" },
      { label: "Push (ntfy)", ok: system.ntfy, hint: "NTFY_BASE_URL" },
      { label: "Matrix", ok: system.matrix, hint: "MATRIX_HOMESERVER_URL" },
    ];
  }, [data]);

  if (!unlocked) {
    return <UnlockGate adminUsername={adminUsername} onUnlocked={() => setUnlocked(true)} />;
  }

  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-6">
      <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-accent" />
            <h1 className="font-display text-lg font-semibold text-white">Admin settings</h1>
            <Badge tone="accent">{adminUsername}</Badge>
          </div>
          <p className="mt-1 font-mono text-[10px] text-slate-500">
            provider routing · models · users · encrypted workspaces
            {data ? ` · v${data.system.version}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link
            href="/chat/new-chat"
            className="inline-flex h-8 items-center gap-1.5 border border-line bg-surface px-2.5 text-xs text-slate-400 transition hover:border-line-strong hover:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> Chat
          </Link>
          <AdminButton onClick={() => void lock()} disabled={lockBusy}>
            <Lock className="h-3.5 w-3.5" /> {lockBusy ? "Locking…" : "Lock panel"}
          </AdminButton>
        </div>
      </header>

      <nav className="mb-4 flex flex-wrap gap-1 border-b border-line">
        {TABS.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              aria-current={tab === item.id}
              className={cn(
                "-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs transition",
                tab === item.id
                  ? "border-accent text-white"
                  : "border-transparent text-slate-500 hover:text-slate-300",
              )}
            >
              <Icon className="h-3.5 w-3.5" />
              {item.label}
            </button>
          );
        })}
      </nav>

      {error && (
        <div className="mb-4">
          <StatusLine tone="error">{error}</StatusLine>
        </div>
      )}

      {loading && !data && (
        <p className="py-10 text-center font-mono text-[11px] text-slate-600">loading settings…</p>
      )}

      {data && tab === "general" && (
        <div className="space-y-4">
          <AdminCard
            title="Registration"
            description="Controls whether new accounts can be created from the login page."
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-display text-xs font-semibold text-slate-200">
                    Allow new registrations
                  </span>
                  <Badge tone={data.registrationEnabled ? "ok" : "warn"}>
                    {data.registrationEnabled ? "enabled" : "disabled"}
                  </Badge>
                </div>
                <p className="mt-1 text-[11px] text-slate-500">
                  Saved to data/settings.json and applied immediately (no restart).
                </p>
              </div>
              <Toggle
                checked={data.registrationEnabled}
                disabled={registrationBusy}
                onChange={(next) => void setRegistration(next)}
                label="Allow new registrations"
              />
            </div>
          </AdminCard>

          <AttachmentBudgetCard
            attachments={data.attachments}
            registrationEnabled={data.registrationEnabled}
            models={data.models}
            onSaved={(attachments) =>
              setData((current) => (current ? { ...current, attachments } : current))
            }
          />

          <AdminCard title="System status" description="Read-only environment overview.">
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {systemFlags.map((flag) => (
                <SystemFlag key={flag.label} label={flag.label} ok={flag.ok} hint={flag.hint} />
              ))}
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-3 font-mono text-[10px] text-slate-600">
              <span className="inline-flex items-center gap-1">
                <Database className="h-3 w-3" /> data dir: {data.system.dataDir}
              </span>
              <span className="inline-flex items-center gap-1">
                <Globe className="h-3 w-3" /> providers: data/providers.json
              </span>
            </div>
          </AdminCard>

          <AdminCard
            title="Maintenance"
            description="Housekeeping for expired sessions and rate-limit buckets."
            actions={
              <AdminButton onClick={() => void runMaintenance()} disabled={maintenanceBusy}>
                <Wrench className="h-3.5 w-3.5" />
                {maintenanceBusy ? "Running…" : "Run cleanup"}
              </AdminButton>
            }
          >
            {maintenanceNotice ? (
              <StatusLine tone="ok">{maintenanceNotice}</StatusLine>
            ) : (
              <p className="text-[11px] text-slate-500">
                Expired login sessions and old rate-limit buckets are also cleaned automatically once
                per hour; this just forces it now.
              </p>
            )}
          </AdminCard>
        </div>
      )}

      {data && tab === "providers" && (
        <ProvidersPanel
          providers={data.providers}
          onSaved={(providers) => {
            // New/removed providers change the catalog — drop the client cache
            // so the Models tab refetches instead of serving the old list.
            invalidateModelSelectCache();
            setData((current) => (current ? { ...current, providers } : current));
          }}
        />
      )}

      {data && tab === "models" && (
        <ModelsPanel
          models={data.models}
          registrationEnabled={data.registrationEnabled}
          onSaved={(next) =>
            setData((current) =>
              current
                ? { ...current, models: next.models, registrationEnabled: next.registrationEnabled }
                : current,
            )
          }
        />
      )}

      {data && tab === "desktop" && (
        <DesktopPanel
          key={`${JSON.stringify(data.native)}:${data.nativeDevices
            .map((d) => `${d.id}:${d.revokedAt ?? ""}:${d.activeTokens}`)
            .join(",")}`}
          data={{
            native: data.native,
            nativeUsage: data.nativeUsage,
            nativeDevices: data.nativeDevices,
          }}
          registrationEnabled={data.registrationEnabled}
          models={data.models}
          onSaved={(next) =>
            setData((current) =>
              current
                ? {
                    ...current,
                    native: next.native,
                    nativeUsage: next.nativeUsage,
                    nativeDevices: next.nativeDevices,
                  }
                : current,
            )
          }
        />
      )}

      {tab === "users" && <UsersPanel />}

      {tab === "filespace" && <FilespacePanel />}

      <footer className="mt-6 flex items-center justify-between font-mono text-[10px] text-slate-600">
        <span>data/settings.json · data/providers.json</span>
        <span className="inline-flex items-center gap-1">
          <CircleCheck className="h-3 w-3 text-ok" /> admin session active
        </span>
      </footer>
    </div>
  );
}
