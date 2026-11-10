"use client";

import { useCallback, useEffect, useState } from "react";
import { Database, FolderLock, RefreshCw, Trash2, Users } from "lucide-react";

import type { AdminFilespaceResponse, AdminFilespaceRow } from "@/lib/admin-filespace";
import { formatBytes } from "@/lib/filespace/crypto";
import { cn } from "@/lib/ui";

import {
  AdminButton,
  AdminCard,
  Badge,
  ConfirmModal,
  StatusLine,
  adminFetch,
} from "./admin-ui";

function formatDate(value: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(value));
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="border border-line bg-surface-soft/40 px-3 py-2">
      <div className="font-mono text-[9px] uppercase tracking-[0.14em] text-slate-500">{label}</div>
      <div className="mt-0.5 font-display text-sm font-semibold text-white">{value}</div>
    </div>
  );
}

export function FilespacePanel() {
  const [data, setData] = useState<AdminFilespaceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [target, setTarget] = useState<AdminFilespaceRow | null>(null);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await adminFetch<AdminFilespaceResponse>("/api/admin/filespace"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load workspaces.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => void load(), 0);
    return () => clearTimeout(timer);
  }, [load]);

  const confirmDelete = async () => {
    if (!target) return;
    setDeleting(true);
    setError(null);
    try {
      await adminFetch(`/api/admin/filespace/${encodeURIComponent(target.id)}`, {
        method: "DELETE",
      });
      setNotice("Workspace and its ciphertext were deleted.");
      setTarget(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Deletion failed.");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-4">
      <AdminCard
        title="Encrypted workspaces"
        description="Names and members are decrypted in the browser only; this list shows what the server stores."
        actions={
          <AdminButton onClick={() => void load()} disabled={loading}>
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
            {loading ? "Loading…" : "Refresh"}
          </AdminButton>
        }
      >
        {error ? (
          <StatusLine tone="error">{error}</StatusLine>
        ) : notice ? (
          <div className="mb-3">
            <StatusLine tone="ok">{notice}</StatusLine>
          </div>
        ) : null}

        {data ? (
          <>
            <div className="mb-4 flex flex-wrap items-center gap-2">
              <Badge tone={data.stats.enabled ? "ok" : "warn"}>
                {data.stats.enabled ? "enabled" : "disabled"}
              </Badge>
              <span className="font-mono text-[10px] text-slate-600">FILESPACE_ENABLED</span>
            </div>
            <div className="mb-4 grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
              <Stat label="Workspaces" value={data.stats.workspaces} />
              <Stat label="Members" value={data.stats.members} />
              <Stat label="Vaults" value={data.stats.vaults} />
              <Stat label="Active invites" value={data.stats.invites} />
              <Stat label="Entries" value={data.stats.entries} />
              <Stat label="Ciphertext" value={formatBytes(data.stats.bytes)} />
            </div>
          </>
        ) : null}

        {loading && !data ? (
          <p className="py-8 text-center font-mono text-[11px] text-slate-600">loading workspaces…</p>
        ) : data && data.workspaces.length === 0 ? (
          <div className="flex flex-col items-center gap-2 border border-dashed border-line py-10 text-center">
            <FolderLock className="h-6 w-6 text-slate-600" />
            <p className="text-xs text-slate-500">No encrypted workspaces yet.</p>
          </div>
        ) : data ? (
          <div className="divide-y divide-line border border-line">
            {data.workspaces.map((workspace) => (
              <div
                key={workspace.id}
                className="flex flex-wrap items-center gap-3 bg-surface px-3 py-3"
              >
                <span className="flex h-8 w-8 shrink-0 items-center justify-center border border-accent/25 bg-accent/10 text-accent">
                  <FolderLock className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[10px] text-slate-400">{workspace.id}</span>
                    <Badge tone="neutral">encrypted name</Badge>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[9px] text-slate-600">
                    <span className="inline-flex items-center gap-1">
                      <Users className="h-3 w-3" /> {workspace.creatorUsername}
                    </span>
                    <span>
                      {workspace.memberCount} member{workspace.memberCount === 1 ? "" : "s"}
                    </span>
                    <span>
                      {workspace.entryCount} entr{workspace.entryCount === 1 ? "y" : "ies"}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Database className="h-3 w-3" /> {formatBytes(workspace.bytes)}
                    </span>
                    <span>{workspace.inviteCount} invite(s)</span>
                    <span>created {formatDate(workspace.createdAt)}</span>
                    <span>updated {formatDate(workspace.updatedAt)}</span>
                  </div>
                </div>
                <AdminButton variant="danger" onClick={() => setTarget(workspace)}>
                  <Trash2 className="h-3.5 w-3.5" /> Delete
                </AdminButton>
              </div>
            ))}
          </div>
        ) : null}
      </AdminCard>

      <ConfirmModal
        open={target !== null}
        title="Delete encrypted workspace?"
        confirmLabel="Delete workspace"
        confirmDisabled={deleting}
        busy={deleting}
        onClose={() => setTarget(null)}
        onConfirm={() => void confirmDelete()}
      >
        <p>
          Every entry, version and stored ciphertext will be erased for all members. The workspace
          name is encrypted and cannot be read here.
        </p>
        {target ? (
          <div className="border border-line bg-surface-soft px-2.5 py-2 font-mono text-[10px] text-slate-400">
            <div>id: {target.id}</div>
            <div>creator: {target.creatorUsername}</div>
            <div>{formatBytes(target.bytes)} ciphertext</div>
          </div>
        ) : null}
      </ConfirmModal>
    </div>
  );
}
