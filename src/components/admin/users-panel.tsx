"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Mail, RefreshCw, Trash2, UserRound } from "lucide-react";

import { cn } from "@/lib/ui";

import { AdminCard, AdminButton, Badge, ConfirmModal, StatusLine, adminInputClass, adminFetch } from "./admin-ui";

type AdminUserRow = {
  id: string;
  username: string;
  isSystem: boolean;
  isAdmin: boolean;
  createdAt: string;
  email: { address: string; verified: boolean } | null;
  counts: { chats: number; agentSessions: number; mobileTasks: number; sessions: number };
};

type UsersResponse = {
  users: AdminUserRow[];
  nextCursor: string | null;
  total: number;
  stats: { users: number; chats: number; messages: number; agentSessions: number };
};

function formatDate(iso: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(iso));
}

export function UsersPanel() {
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<AdminUserRow | null>(null);
  const [confirmInput, setConfirmInput] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [emailTarget, setEmailTarget] = useState<AdminUserRow | null>(null);
  const [emailInput, setEmailInput] = useState("");
  const [emailSaving, setEmailSaving] = useState(false);
  const [emailError, setEmailError] = useState<string | null>(null);

  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async (nextCursor: string | null) => {
    if (nextCursor) setLoadingMore(true);
    else setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ limit: "10" });
      if (nextCursor) params.set("cursor", nextCursor);
      const data = await adminFetch<UsersResponse>(`/api/admin/users?${params.toString()}`);
      setUsers((current) => (nextCursor ? [...current, ...data.users] : data.users));
      setCursor(data.nextCursor);
      setTotal(data.total);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load users.");
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, []);

  useEffect(() => {
    // Defer past the effect body so React's set-state-in-effect rule is happy.
    const timer = setTimeout(() => void load(null), 0);
    return () => clearTimeout(timer);
  }, [load]);

  // Infinite scroll: fetch the next page when the sentinel becomes visible.
  useEffect(() => {
    const node = sentinelRef.current;
    if (!node || !cursor || loadingMore) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) void load(cursor);
      },
      { rootMargin: "120px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [cursor, loadingMore, load]);

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await adminFetch(`/api/admin/users/${encodeURIComponent(deleteTarget.id)}`, {
        method: "DELETE",
        body: JSON.stringify({ confirmUsername: confirmInput.trim() }),
      });
      setUsers((current) => current.filter((user) => user.id !== deleteTarget.id));
      setTotal((current) => (current === null ? current : Math.max(0, current - 1)));
      setNotice(`Account “${deleteTarget.username}” and all of its data were deleted.`);
      setDeleteTarget(null);
      setConfirmInput("");
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "Deletion failed.");
    } finally {
      setDeleting(false);
    }
  };

  const confirmMatches =
    deleteTarget !== null &&
    confirmInput.trim().toLowerCase() === deleteTarget.username.toLowerCase();

  const openEmailModal = (user: AdminUserRow) => {
    setEmailTarget(user);
    setEmailInput(user.email?.address ?? "");
    setEmailError(null);
  };

  const saveEmail = async () => {
    if (!emailTarget) return;
    setEmailSaving(true);
    setEmailError(null);
    try {
      const data = await adminFetch<{ email: { address: string; verified: boolean } }>(
        `/api/admin/users/${encodeURIComponent(emailTarget.id)}/email`,
        { method: "PUT", body: JSON.stringify({ address: emailInput.trim() }) },
      );
      const target = emailTarget;
      setUsers((current) => current.map((u) => (u.id === target.id ? { ...u, email: data.email } : u)));
      setNotice(`Email ${data.email.address} assigned to “${target.username}”.`);
      setEmailTarget(null);
    } catch (err) {
      setEmailError(err instanceof Error ? err.message : "Could not save email.");
    } finally {
      setEmailSaving(false);
    }
  };

  const removeEmail = async () => {
    if (!emailTarget) return;
    setEmailSaving(true);
    setEmailError(null);
    try {
      await adminFetch(`/api/admin/users/${encodeURIComponent(emailTarget.id)}/email`, {
        method: "DELETE",
      });
      const target = emailTarget;
      setUsers((current) => current.map((u) => (u.id === target.id ? { ...u, email: null } : u)));
      setNotice(`Email removed from “${target.username}”.`);
      setEmailTarget(null);
    } catch (err) {
      setEmailError(err instanceof Error ? err.message : "Could not remove email.");
    } finally {
      setEmailSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <AdminCard
        title="Users"
        description="Newest first. Assign a verified email per account, or delete the account and all of its data."
        actions={
          <AdminButton onClick={() => void load(null)} disabled={loading}>
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} /> Refresh
          </AdminButton>
        }
      >
        <div className="space-y-2">
          {loading && users.length === 0 && (
            <p className="py-6 text-center font-mono text-[11px] text-slate-600">loading users…</p>
          )}

          {users.map((user) => (
            <div
              key={user.id}
              className="flex flex-wrap items-center gap-3 border border-line bg-surface-soft/40 px-3 py-2.5"
            >
              <span className="flex h-8 w-8 shrink-0 items-center justify-center border border-line-strong bg-surface font-display text-sm font-semibold uppercase text-slate-300">
                {user.username.slice(0, 1)}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate font-mono text-xs text-white">{user.username}</span>
                  {user.isAdmin && <Badge tone="accent">admin</Badge>}
                  {user.isSystem && <Badge tone="neutral">system</Badge>}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[10px] text-slate-500">
                  <span>joined {formatDate(user.createdAt)}</span>
                  <span className={cn("inline-flex items-center gap-1", user.email ? "text-slate-300" : "text-slate-600")}>
                    <Mail className="h-3 w-3" />
                    {user.email ? user.email.address : "no email"}
                    {user.email && !user.email.verified && <span className="text-warn">unverified</span>}
                  </span>
                  <span>{user.counts.chats} chats</span>
                  <span>{user.counts.agentSessions} agent sessions</span>
                  <span>{user.counts.mobileTasks} tasks</span>
                  <span>{user.counts.sessions} sessions</span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => openEmailModal(user)}
                title={`Assign email to ${user.username}`}
                className="pressable inline-flex h-7 shrink-0 items-center gap-1 border border-line px-2 text-[11px] text-slate-500 transition hover:border-accent/50 hover:text-accent"
              >
                <Mail className="h-3.5 w-3.5" /> Email
              </button>
              <button
                type="button"
                onClick={() => {
                  setDeleteTarget(user);
                  setConfirmInput("");
                  setDeleteError(null);
                }}
                disabled={user.isAdmin || user.isSystem}
                title={
                  user.isAdmin
                    ? "The admin account cannot be deleted"
                    : user.isSystem
                      ? "System accounts cannot be deleted"
                      : `Delete ${user.username}`
                }
                className="pressable inline-flex h-7 shrink-0 items-center gap-1 border border-line px-2 text-[11px] text-slate-500 transition hover:border-danger/50 hover:text-danger disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-line disabled:hover:text-slate-500"
              >
                <Trash2 className="h-3.5 w-3.5" /> Delete
              </button>
            </div>
          ))}

          {!loading && users.length === 0 && (
            <p className="py-6 text-center font-mono text-[11px] text-slate-600">no users</p>
          )}

          <div ref={sentinelRef} className="h-px" />

          {loadingMore && (
            <p className="py-2 text-center font-mono text-[10px] text-slate-600">loading more…</p>
          )}

          {cursor && !loadingMore && (
            <div className="flex justify-center pt-1">
              <AdminButton onClick={() => void load(cursor)}>Load more</AdminButton>
            </div>
          )}

          {!cursor && !loading && users.length > 0 && (
            <p className="pt-1 text-center font-mono text-[10px] text-slate-600">
              {total !== null ? `${users.length} of ${total}` : null} · end of list
            </p>
          )}

          {error && <StatusLine tone="error">{error}</StatusLine>}
          {notice && <StatusLine tone="ok">{notice}</StatusLine>}
        </div>
      </AdminCard>

      <ConfirmModal
        open={deleteTarget !== null}
        title="Delete user account"
        confirmLabel="Delete permanently"
        confirmDisabled={!confirmMatches}
        busy={deleting}
        onConfirm={() => void confirmDelete()}
        onClose={() => {
          if (!deleting) {
            setDeleteTarget(null);
            setConfirmInput("");
            setDeleteError(null);
          }
        }}
      >
        {deleteTarget && (
          <>
            <p>
              This permanently deletes{" "}
              <span className="font-mono text-slate-200">{deleteTarget.username}</span> including:
            </p>
            <ul className="space-y-1 border border-line bg-surface-soft/50 px-3 py-2 font-mono text-[10px] text-slate-400">
              <li>
                <UserRound className="mr-1 inline h-3 w-3" />
                {deleteTarget.counts.chats} chats and all of their messages
              </li>
              <li>
                <UserRound className="mr-1 inline h-3 w-3" />
                {deleteTarget.counts.agentSessions} agent sessions + on-disk workspaces
              </li>
              <li>
                <UserRound className="mr-1 inline h-3 w-3" />
                {deleteTarget.counts.mobileTasks} tasks, mobile tokens, verified email, custom agents
              </li>
            </ul>
            <p className="text-slate-500">
              Type <span className="font-mono text-slate-300">{deleteTarget.username}</span> to confirm.
              This cannot be undone.
            </p>
            <input
              value={confirmInput}
              onChange={(event) => setConfirmInput(event.target.value)}
              placeholder={deleteTarget.username}
              autoFocus
              spellCheck={false}
              className={adminInputClass}
            />
            {deleteError && <StatusLine tone="error">{deleteError}</StatusLine>}
          </>
        )}
      </ConfirmModal>

      <ConfirmModal
        open={emailTarget !== null}
        title="Assign email"
        confirmLabel="Save email"
        confirmVariant="primary"
        confirmDisabled={emailSaving || emailInput.trim().length === 0}
        busy={emailSaving}
        onConfirm={() => void saveEmail()}
        onClose={() => {
          if (!emailSaving) {
            setEmailTarget(null);
            setEmailError(null);
          }
        }}
      >
        {emailTarget && (
          <>
            <p>
              Only the admin can set this. Assigning an email to{" "}
              <span className="font-mono text-slate-200">{emailTarget.username}</span> marks it
              verified immediately, and the agent will use it as the default{" "}
              <span className="font-mono text-slate-300">send_email</span> recipient.
            </p>
            <input
              value={emailInput}
              onChange={(event) => setEmailInput(event.target.value)}
              placeholder="name@example.com"
              type="email"
              autoFocus
              spellCheck={false}
              className={adminInputClass}
            />
            {emailTarget.email && (
              <p className="text-slate-500">
                Current:{" "}
                <span className="font-mono text-slate-300">{emailTarget.email.address}</span>{" "}
                {emailTarget.email.verified ? "(verified)" : "(unverified)"}
              </p>
            )}
            {emailTarget.email && (
              <div>
                <AdminButton
                  variant="ghost"
                  disabled={emailSaving}
                  onClick={() => void removeEmail()}
                >
                  Remove email
                </AdminButton>
              </div>
            )}
            {emailError && <StatusLine tone="error">{emailError}</StatusLine>}
          </>
        )}
      </ConfirmModal>
    </div>
  );
}
