"use client";

import { useMemo, useState } from "react";
import { Laptop, RefreshCw, Save, ShieldAlert, Trash2 } from "lucide-react";

import type { NativeSettings } from "@native-protocol";
import type { NativeAdminDevice, NativeAdminUsage } from "@/lib/native/admin-usage";
import type { AppModelSettings } from "@/lib/app-settings";
import { RUNTIME_MODES, type RuntimeMode } from "@native-protocol";

import { AdminButton, AdminCard, Badge, StatusLine, Toggle, adminFetch, adminInputClass } from "./admin-ui";

type PanelData = {
  native: NativeSettings;
  nativeUsage: NativeAdminUsage | null;
  nativeDevices: NativeAdminDevice[];
};

function NumberField({
  label,
  hint,
  value,
  min,
  max,
  step = 1,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onChange: (next: number) => void;
}) {
  return (
    <label className="block space-y-1">
      <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-slate-500">{label}</span>
      <input
        type="number"
        value={Number.isFinite(value) ? value : 0}
        min={min}
        max={max}
        step={step}
        onChange={(event) => onChange(Number(event.target.value))}
        className={adminInputClass}
      />
      {hint && <span className="block text-[10px] text-slate-600">{hint}</span>}
    </label>
  );
}

function CheckField({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 border border-line bg-surface-soft/40 px-3 py-2">
      <span className="text-[11px] text-slate-300">{label}</span>
      <Toggle checked={checked} onChange={onChange} label={label} />
    </div>
  );
}

function formatNumber(n: number): string {
  return new Intl.NumberFormat("en-US").format(n);
}

export function DesktopPanel({
  data,
  registrationEnabled,
  models,
  onSaved,
}: {
  data: PanelData;
  registrationEnabled: boolean;
  models: AppModelSettings;
  onSaved: (next: PanelData) => void;
}) {
  const [draft, setDraft] = useState<NativeSettings>(data.native);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [devices, setDevices] = useState<NativeAdminDevice[]>(data.nativeDevices);

  const dirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(data.native),
    [draft, data.native],
  );

  const setField = <K extends keyof NativeSettings>(key: K, value: NativeSettings[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setError(null);
    setNotice(null);
  };

  const setNested = <K extends "inference" | "cloudTools" | "cloudTasks" | "handoff" | "desktopPolicy">(
    key: K,
    patch: Partial<NativeSettings[K]>,
  ) => {
    setDraft((current) => ({ ...current, [key]: { ...current[key], ...patch } }));
    setError(null);
    setNotice(null);
  };

  const toggleMode = (mode: RuntimeMode) => {
    setDraft((current) => {
      const has = current.allowedModes.includes(mode);
      const next = has
        ? current.allowedModes.filter((m) => m !== mode)
        : RUNTIME_MODES.filter((m) => m === mode || current.allowedModes.includes(m));
      return { ...current, allowedModes: next.length ? [...next] : current.allowedModes };
    });
    setError(null);
  };

  const save = async () => {
    if (!draft.allowedModes.length) {
      setError("At least one mode must be allowed.");
      return;
    }
    if (draft.minAppVersion && !/^[0-9]+(\.[0-9]+){0,3}([-+][0-9A-Za-z.-]+)?$/.test(draft.minAppVersion)) {
      setError("Minimum app version must look like 0.1.0 (or be empty).");
      return;
    }
    if (draft.updateEndpoint && !/^https?:\/\//i.test(draft.updateEndpoint)) {
      setError("Update endpoint must be an http(s) URL or empty.");
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const result = await adminFetch<PanelData & { registrationEnabled: boolean; models: AppModelSettings }>(
        "/api/admin/settings",
        {
          method: "PUT",
          body: JSON.stringify({ registrationEnabled, models, native: draft }),
        },
      );
      onSaved({
        native: result.native,
        nativeUsage: result.nativeUsage ?? data.nativeUsage,
        nativeDevices: result.nativeDevices ?? devices,
      });
      setDevices(result.nativeDevices ?? devices);
      setDraft(result.native);
      setNotice("Desktop settings saved. Changes apply on the next API request (hot reload).");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save desktop settings.");
    } finally {
      setSaving(false);
    }
  };

  const revokeDevice = async (deviceId: string) => {
    setRevoking(deviceId);
    setError(null);
    setNotice(null);
    try {
      await adminFetch(`/api/admin/native/devices/${encodeURIComponent(deviceId)}`, {
        method: "DELETE",
      });
      setDevices((current) =>
        current.map((d) => (d.id === deviceId ? { ...d, revokedAt: new Date().toISOString(), activeTokens: 0 } : d)),
      );
      setNotice("Device revoked. Its tokens are invalid and its event stream closes.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not revoke device.");
    } finally {
      setRevoking(null);
    }
  };

  const usage = data.nativeUsage;

  return (
    <div className="space-y-4">
      <AdminCard
        title="Desktop app"
        description="Native Tauri client policy, inference gateway limits, cloud tools/tasks, handoff, and device overview."
        actions={
          <>
            <AdminButton onClick={() => setDraft(data.native)} disabled={!dirty || saving}>
              <RefreshCw className="h-3.5 w-3.5" /> Reset
            </AdminButton>
            <AdminButton variant="primary" onClick={() => void save()} disabled={!dirty || saving}>
              <Save className="h-3.5 w-3.5" /> {saving ? "Saving…" : "Save desktop settings"}
            </AdminButton>
          </>
        }
      >
        <div className="space-y-5">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="border border-line bg-surface-soft/40 px-3 py-2 sm:col-span-2 lg:col-span-1">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="font-display text-xs font-semibold text-slate-200">Native API enabled</div>
                  <p className="mt-0.5 text-[10px] text-slate-500">When off, all native routes answer 403.</p>
                </div>
                <Toggle
                  checked={draft.enabled}
                  onChange={(next) => setField("enabled", next)}
                  label="Native API enabled"
                />
              </div>
            </div>
            <label className="block space-y-1">
              <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-slate-500">
                Minimum app version
              </span>
              <input
                value={draft.minAppVersion}
                onChange={(event) => setField("minAppVersion", event.target.value)}
                placeholder="e.g. 0.1.0 (empty = no gate)"
                className={adminInputClass}
              />
              {draft.minAppVersion && (
                <span className="flex items-center gap-1 text-[10px] text-warn">
                  <ShieldAlert className="h-3 w-3" /> Older clients get 403 version_too_old.
                </span>
              )}
            </label>
            <label className="block space-y-1">
              <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-slate-500">
                Update endpoint
              </span>
              <input
                value={draft.updateEndpoint}
                onChange={(event) => setField("updateEndpoint", event.target.value)}
                placeholder="empty = GitHub releases"
                className={adminInputClass}
              />
            </label>
          </div>

          <div>
            <div className="mb-1.5 font-mono text-[10px] uppercase tracking-[0.12em] text-slate-500">
              Allowed modes
            </div>
            <div className="flex flex-wrap gap-2">
              {RUNTIME_MODES.map((mode) => {
                const active = draft.allowedModes.includes(mode);
                return (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => toggleMode(mode)}
                    className={
                      active
                        ? "border border-accent/50 bg-accent/10 px-2.5 py-1 font-mono text-[10px] uppercase tracking-wide text-accent"
                        : "border border-line bg-surface-soft px-2.5 py-1 font-mono text-[10px] uppercase tracking-wide text-slate-500"
                    }
                    aria-pressed={active}
                  >
                    {mode}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <NumberField
              label="Access token TTL (min)"
              value={draft.accessTokenTtlMinutes}
              min={1}
              max={43200}
              onChange={(v) => setField("accessTokenTtlMinutes", v)}
            />
            <NumberField
              label="Refresh token TTL (days)"
              value={draft.refreshTokenTtlDays}
              min={1}
              max={3650}
              onChange={(v) => setField("refreshTokenTtlDays", v)}
            />
            <NumberField
              label="Max devices / user"
              value={draft.maxDevicesPerUser}
              min={1}
              max={1000}
              onChange={(v) => setField("maxDevicesPerUser", v)}
            />
            <div className="space-y-1">
              <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-slate-500">
                Server protocol
              </span>
              <div className="flex h-[34px] items-center border border-line bg-surface-soft px-2.5 font-mono text-xs text-slate-400">
                v{draft.protocolMin} minimum (server speaks v1)
              </div>
            </div>
          </div>
        </div>
      </AdminCard>

      <div className="grid gap-4 lg:grid-cols-2">
        <AdminCard title="Inference limits" description="Gateway caps per device/user. 0 token budget = unlimited.">
          <div className="grid gap-3 sm:grid-cols-2">
            <NumberField
              label="Max input characters"
              value={draft.inference.maxInputCharacters}
              min={0}
              onChange={(v) => setNested("inference", { maxInputCharacters: v })}
            />
            <NumberField
              label="Max messages"
              value={draft.inference.maxMessages}
              min={1}
              onChange={(v) => setNested("inference", { maxMessages: v })}
            />
            <NumberField
              label="Max output tokens"
              value={draft.inference.maxOutputTokens}
              min={1}
              onChange={(v) => setNested("inference", { maxOutputTokens: v })}
            />
            <NumberField
              label="Requests / min / device"
              value={draft.inference.requestsPerMinutePerDevice}
              min={0}
              onChange={(v) => setNested("inference", { requestsPerMinutePerDevice: v })}
            />
            <NumberField
              label="Daily token budget / user"
              hint="0 = unlimited"
              value={draft.inference.dailyTokenBudgetPerUser}
              min={0}
              onChange={(v) => setNested("inference", { dailyTokenBudgetPerUser: v })}
            />
            <NumberField
              label="Concurrent inference / user"
              value={draft.inference.maxConcurrentRequests}
              min={1}
              onChange={(v) => setNested("inference", { maxConcurrentRequests: v })}
            />
          </div>
        </AdminCard>

        <AdminCard title="Cloud tools + staging" description="Hidden staging workspace for Mixed mode.">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <CheckField
                label="Cloud tools enabled (Mixed mode)"
                checked={draft.cloudTools.enabled}
                onChange={(v) => setNested("cloudTools", { enabled: v })}
              />
            </div>
            <NumberField
              label="Max staged file bytes"
              value={draft.cloudTools.maxStagedFileBytes}
              min={1}
              onChange={(v) => setNested("cloudTools", { maxStagedFileBytes: v })}
            />
            <NumberField
              label="Max staged files"
              value={draft.cloudTools.maxStagedFiles}
              min={1}
              onChange={(v) => setNested("cloudTools", { maxStagedFiles: v })}
            />
            <NumberField
              label="Max workspace bytes"
              value={draft.cloudTools.maxWorkspaceBytes}
              min={1}
              onChange={(v) => setNested("cloudTools", { maxWorkspaceBytes: v })}
            />
          </div>
        </AdminCard>

        <AdminCard title="Cloud tasks" description="Headless server runs spawned from Mixed chats.">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <CheckField
                label="Cloud tasks enabled"
                checked={draft.cloudTasks.enabled}
                onChange={(v) => setNested("cloudTasks", { enabled: v })}
              />
              <div className="mt-2">
                <CheckField
                  label="Allow per-task model override"
                  checked={draft.cloudTasks.allowModelOverride}
                  onChange={(v) => setNested("cloudTasks", { allowModelOverride: v })}
                />
              </div>
            </div>
            <NumberField
              label="Max concurrent / user"
              value={draft.cloudTasks.maxConcurrentPerUser}
              min={1}
              onChange={(v) => setNested("cloudTasks", { maxConcurrentPerUser: v })}
            />
            <NumberField
              label="Max run seconds"
              value={draft.cloudTasks.maxRunSeconds}
              min={1}
              onChange={(v) => setNested("cloudTasks", { maxRunSeconds: v })}
            />
            <NumberField
              label="Max attachments"
              value={draft.cloudTasks.maxAttachments}
              min={1}
              onChange={(v) => setNested("cloudTasks", { maxAttachments: v })}
            />
            <NumberField
              label="Max attachment bytes"
              value={draft.cloudTasks.maxAttachmentBytes}
              min={1}
              onChange={(v) => setNested("cloudTasks", { maxAttachmentBytes: v })}
            />
          </div>
        </AdminCard>

        <AdminCard title="Handoff" description="Bidirectional workspace + transcript transfer.">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <CheckField
                label="Handoff enabled"
                checked={draft.handoff.enabled}
                onChange={(v) => setNested("handoff", { enabled: v })}
              />
              <div className="mt-2 grid gap-2">
                <CheckField
                  label="Bidirectional (allow desktop → cloud and cloud → desktop)"
                  checked={draft.handoff.bidirectional}
                  onChange={(v) => setNested("handoff", { bidirectional: v })}
                />
                <CheckField
                  label="Allow automatic continuation after push"
                  checked={draft.handoff.allowAutomaticContinuation}
                  onChange={(v) => setNested("handoff", { allowAutomaticContinuation: v })}
                />
              </div>
            </div>
            <NumberField
              label="Max files"
              value={draft.handoff.maxFiles}
              min={1}
              onChange={(v) => setNested("handoff", { maxFiles: v })}
            />
            <NumberField
              label="Max total bytes"
              value={draft.handoff.maxTotalBytes}
              min={1}
              onChange={(v) => setNested("handoff", { maxTotalBytes: v })}
            />
            <NumberField
              label="Transfer TTL (seconds)"
              value={draft.handoff.transferTtlSeconds}
              min={60}
              onChange={(v) => setNested("handoff", { transferTtlSeconds: v })}
            />
          </div>
        </AdminCard>
      </div>

      <AdminCard
        title="Desktop policy ceiling"
        description="Enforced client-side as a ceiling for local features; server-owned limits above are hard boundaries."
      >
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          <CheckField
            label="Allow Full Access mode"
            checked={draft.desktopPolicy.allowFullAccess}
            onChange={(v) => setNested("desktopPolicy", { allowFullAccess: v })}
          />
          <CheckField
            label="Allow local MCP servers"
            checked={draft.desktopPolicy.allowMcp}
            onChange={(v) => setNested("desktopPolicy", { allowMcp: v })}
          />
          <CheckField
            label="Allow local subagents"
            checked={draft.desktopPolicy.allowSubagents}
            onChange={(v) => setNested("desktopPolicy", { allowSubagents: v })}
          />
          <CheckField
            label="Require computer-use grant"
            checked={draft.desktopPolicy.requireComputerUseGrant}
            onChange={(v) => setNested("desktopPolicy", { requireComputerUseGrant: v })}
          />
          <CheckField
            label="Allow computer use"
            checked={draft.desktopPolicy.allowComputerUse}
            onChange={(v) => setNested("desktopPolicy", { allowComputerUse: v })}
          />
          <CheckField
            label="Allow cloud tasks"
            checked={draft.desktopPolicy.allowCloudTasks}
            onChange={(v) => setNested("desktopPolicy", { allowCloudTasks: v })}
          />
          <CheckField
            label="Allow agent-initiated migration"
            checked={draft.desktopPolicy.allowAgentInitiatedMigration}
            onChange={(v) => setNested("desktopPolicy", { allowAgentInitiatedMigration: v })}
          />
          <CheckField
            label="Allow automatic continuation by default"
            checked={draft.desktopPolicy.allowAutomaticContinuation}
            onChange={(v) => setNested("desktopPolicy", { allowAutomaticContinuation: v })}
          />
          <NumberField
            label="Max subagent parallelism"
            value={draft.desktopPolicy.maxSubagentParallelism}
            min={1}
            max={16}
            onChange={(v) => setNested("desktopPolicy", { maxSubagentParallelism: v })}
          />
        </div>
      </AdminCard>

      {error && <StatusLine tone="error">{error}</StatusLine>}
      {notice && <StatusLine tone="ok">{notice}</StatusLine>}
      {dirty && !error && <p className="font-mono text-[10px] text-warn">Unsaved desktop changes.</p>}

      <AdminCard title="Usage — last 30 days" description="Inference requests and token totals recorded by the gateway.">
        {!usage ? (
          <p className="text-[11px] text-slate-500">No usage data yet.</p>
        ) : (
          <div className="space-y-4">
            <div className="grid gap-2 sm:grid-cols-3">
              <div className="border border-line bg-surface-soft/40 px-3 py-2">
                <div className="font-mono text-[9px] uppercase tracking-wide text-slate-500">Requests</div>
                <div className="font-display text-base text-white">{formatNumber(usage.totals.requests)}</div>
              </div>
              <div className="border border-line bg-surface-soft/40 px-3 py-2">
                <div className="font-mono text-[9px] uppercase tracking-wide text-slate-500">Prompt tokens</div>
                <div className="font-display text-base text-white">{formatNumber(usage.totals.promptTokens)}</div>
              </div>
              <div className="border border-line bg-surface-soft/40 px-3 py-2">
                <div className="font-mono text-[9px] uppercase tracking-wide text-slate-500">Completion tokens</div>
                <div className="font-display text-base text-white">{formatNumber(usage.totals.completionTokens)}</div>
              </div>
            </div>

            {usage.byDevice.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[11px]">
                  <thead className="font-mono text-[9px] uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="px-2 py-1">Device</th>
                      <th className="px-2 py-1">User</th>
                      <th className="px-2 py-1 text-right">Requests</th>
                      <th className="px-2 py-1 text-right">Prompt</th>
                      <th className="px-2 py-1 text-right">Completion</th>
                      <th className="px-2 py-1 text-right">Cached</th>
                    </tr>
                  </thead>
                  <tbody className="text-slate-300">
                    {usage.byDevice.slice(0, 25).map((row) => (
                      <tr key={row.deviceId} className="border-t border-line">
                        <td className="px-2 py-1">{row.deviceName}</td>
                        <td className="px-2 py-1 font-mono text-slate-500">{row.username}</td>
                        <td className="px-2 py-1 text-right font-mono">{formatNumber(row.requests)}</td>
                        <td className="px-2 py-1 text-right font-mono">{formatNumber(row.promptTokens)}</td>
                        <td className="px-2 py-1 text-right font-mono">{formatNumber(row.completionTokens)}</td>
                        <td className="px-2 py-1 text-right font-mono">{formatNumber(row.cachedTokens)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {usage.days.length > 0 && (
              <div className="max-h-52 overflow-y-auto border border-line">
                <table className="w-full text-left text-[11px]">
                  <thead className="sticky top-0 bg-surface font-mono text-[9px] uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="px-2 py-1">Day</th>
                      <th className="px-2 py-1">User</th>
                      <th className="px-2 py-1 text-right">Requests</th>
                      <th className="px-2 py-1 text-right">Prompt</th>
                      <th className="px-2 py-1 text-right">Completion</th>
                    </tr>
                  </thead>
                  <tbody className="text-slate-300">
                    {usage.days.map((row) => (
                      <tr key={`${row.dayKey}-${row.userId}`} className="border-t border-line">
                        <td className="px-2 py-1 font-mono">{row.dayKey}</td>
                        <td className="px-2 py-1 font-mono text-slate-500">{row.username}</td>
                        <td className="px-2 py-1 text-right font-mono">{formatNumber(row.requestCount)}</td>
                        <td className="px-2 py-1 text-right font-mono">{formatNumber(row.promptTokens)}</td>
                        <td className="px-2 py-1 text-right font-mono">{formatNumber(row.completionTokens)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </AdminCard>

      <AdminCard
        title="Desktop devices"
        description="Every registered native client. Revoking invalidates all tokens and closes its event stream."
      >
        {devices.length === 0 ? (
          <p className="text-[11px] text-slate-500">No desktop devices have connected yet.</p>
        ) : (
          <div className="space-y-2">
            {devices.map((device) => {
              const revoked = Boolean(device.revokedAt);
              return (
                <div
                  key={device.id}
                  className="flex flex-wrap items-center justify-between gap-2 border border-line bg-surface-soft/40 px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Laptop className="h-3.5 w-3.5 text-slate-500" />
                      <span className="truncate font-display text-xs font-semibold text-slate-200">
                        {device.name}
                      </span>
                      <Badge tone={revoked ? "danger" : "ok"}>{revoked ? "revoked" : "active"}</Badge>
                      <span className="font-mono text-[10px] text-slate-500">
                        {device.platform} · v{device.appVersion}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[10px] text-slate-600">
                      {device.username} · install {device.installId} · {device.activeTokens} active token(s) · last seen{" "}
                      {new Date(device.lastSeenAt).toLocaleString()}
                    </div>
                  </div>
                  <AdminButton
                    variant="danger"
                    disabled={revoked || revoking === device.id}
                    onClick={() => void revokeDevice(device.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {revoking === device.id ? "Revoking…" : "Revoke"}
                  </AdminButton>
                </div>
              );
            })}
          </div>
        )}
      </AdminCard>
    </div>
  );
}
