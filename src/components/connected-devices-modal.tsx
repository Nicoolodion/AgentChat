"use client";

import { useCallback, useEffect, useState } from "react";
import { Laptop, MonitorSmartphone, RefreshCw, ShieldOff, X } from "lucide-react";

import type { UserDeviceListItem } from "@native-protocol";
import { cn } from "@/lib/ui";
import { Badge } from "@/components/admin/admin-ui";

type BrowserSession = {
  id: string;
  createdAt: string;
  expiresAt: string;
  current: boolean;
};

type DevicesPayload = {
  devices: UserDeviceListItem[];
  sessions: BrowserSession[];
};

function formatWhen(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

/**
 * Compact "Connected devices" dialog linked from the chat sidebar/header.
 * Lists the signed-in user's native desktop devices and browser sessions and
 * lets them revoke each one. Uses cookie auth + the standard CSRF header.
 */
export function ConnectedDevicesModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [data, setData] = useState<DevicesPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/devices", { credentials: "same-origin" });
      const json = (await res.json().catch(() => ({}))) as DevicesPayload & { error?: string };
      if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
      setData({ devices: json.devices ?? [], sessions: json.sessions ?? [] });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load connected devices.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => void load(), 0);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, load, onClose]);

  const revoke = async (kind: "device" | "session", id: string) => {
    setBusyId(`${kind}:${id}`);
    setError(null);
    try {
      const res = await fetch("/api/devices", {
        method: "DELETE",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "ChatInterface",
        },
        body: JSON.stringify({ kind, id }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
      if (kind === "session") {
        await load();
      } else {
        setData((current) =>
          current
            ? {
                ...current,
                devices: current.devices.map((d) =>
                  d.id === id
                    ? {
                        ...d,
                        revokedAt: new Date().toISOString(),
                        activeTokens: 0,
                      }
                    : d,
                ),
              }
            : current,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not revoke.");
    } finally {
      setBusyId(null);
    }
  };

  if (!open) return null;

  const devices = data?.devices ?? [];
  const sessions = data?.sessions ?? [];

  return (
    <div
      className="animate-overlay-in fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Connected devices"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="animate-rise-in flex max-h-[85vh] w-full max-w-xl flex-col border border-line-strong bg-surface shadow-2xl shadow-black/50">
        <header className="flex items-center justify-between gap-2 border-b border-line px-4 py-3">
          <div className="flex items-center gap-2">
            <MonitorSmartphone className="h-4 w-4 text-accent" />
            <h2 className="font-display text-sm font-semibold text-white">Connected devices</h2>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void load()}
              disabled={loading}
              title="Refresh"
              className="rounded-sm p-1.5 text-slate-500 transition hover:bg-surface-soft hover:text-slate-200"
              aria-label="Refresh connected devices"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="Close"
              className="rounded-sm p-1.5 text-slate-500 transition hover:bg-surface-soft hover:text-slate-200"
              aria-label="Close connected devices"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {error && (
            <p className="mb-3 border border-danger/40 bg-danger/10 px-2.5 py-1.5 text-xs text-danger">
              {error}
            </p>
          )}

          {loading && !data && (
            <p className="py-8 text-center font-mono text-[11px] text-slate-600">loading devices…</p>
          )}

          {data && (
            <div className="space-y-5">
              <section>
                <h3 className="mb-2 font-mono text-[10px] uppercase tracking-[0.16em] text-slate-500">
                  Desktop app devices
                </h3>
                {devices.length === 0 ? (
                  <p className="border border-line bg-surface-soft/40 px-3 py-3 text-[11px] text-slate-500">
                    No desktop devices are linked yet. Sign in from the AgentChat desktop app to see it
                    here.
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {devices.map((device) => {
                      const revoked = Boolean(device.revokedAt);
                      const busy = busyId === `device:${device.id}`;
                      return (
                        <li
                          key={device.id}
                          className="flex flex-wrap items-center justify-between gap-2 border border-line bg-surface-soft/40 px-3 py-2"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <Laptop className="h-3.5 w-3.5 text-slate-500" />
                              <span className="truncate font-display text-xs font-semibold text-slate-200">
                                {device.name}
                              </span>
                              <Badge tone={revoked ? "danger" : "ok"}>
                                {revoked ? "revoked" : "active"}
                              </Badge>
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[10px] text-slate-600">
                              {device.platform} · v{device.appVersion} · last seen{" "}
                              {formatWhen(device.lastSeenAt)}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={revoked || busy}
                            onClick={() => void revoke("device", device.id)}
                            className="inline-flex h-7 items-center gap-1.5 border border-danger/40 bg-danger/10 px-2.5 text-[11px] text-danger transition hover:bg-danger/20 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <ShieldOff className="h-3.5 w-3.5" />
                            {busy ? "Revoking…" : "Revoke"}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              <section>
                <h3 className="mb-2 font-mono text-[10px] uppercase tracking-[0.16em] text-slate-500">
                  Browser sessions
                </h3>
                {sessions.length === 0 ? (
                  <p className="border border-line bg-surface-soft/40 px-3 py-3 text-[11px] text-slate-500">
                    No active browser sessions.
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {sessions.map((session) => {
                      const busy = busyId === `session:${session.id}`;
                      return (
                        <li
                          key={session.id}
                          className="flex flex-wrap items-center justify-between gap-2 border border-line bg-surface-soft/40 px-3 py-2"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="font-display text-xs font-semibold text-slate-200">
                                Web browser
                              </span>
                              {session.current && <Badge tone="accent">this session</Badge>}
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[10px] text-slate-600">
                              signed in {formatWhen(session.createdAt)} · expires{" "}
                              {formatWhen(session.expiresAt)}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void revoke("session", session.id)}
                            className="inline-flex h-7 items-center gap-1.5 border border-danger/40 bg-danger/10 px-2.5 text-[11px] text-danger transition hover:bg-danger/20 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <ShieldOff className="h-3.5 w-3.5" />
                            {busy ? "Revoking…" : "Sign out"}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </div>
          )}
        </div>

        <footer className="border-t border-line px-4 py-2.5 font-mono text-[10px] text-slate-600">
          Revoking a device invalidates its tokens immediately and closes its event stream.
        </footer>
      </div>
    </div>
  );
}
