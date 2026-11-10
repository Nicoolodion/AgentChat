"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  Check,
  FolderPlus,
  KeyRound,
  Link2,
  LockKeyhole,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";

import { fsJson } from "@/components/filespace/api";
import { useFilespace } from "@/components/filespace/use-filespace";
import {
  Avatar,
  CopyButton,
  Field,
  Modal,
  PasswordStrength,
  Spinner,
  dangerButtonClass,
  inputClass,
  primaryButtonClass,
  secondaryButtonClass,
} from "@/components/filespace/ui-bits";
import type {
  InviteDto,
  UserDirectoryRow,
  WorkspaceDetail,
  WorkspaceView,
} from "@/components/filespace/types";
import { cn } from "@/lib/ui";

function useDirectory(open: boolean, query: string) {
  const [users, setUsers] = useState<UserDirectoryRow[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      setLoading(true);
      fsJson<{ users: UserDirectoryRow[] }>(
        `/api/filespace/users${query.trim() ? `?q=${encodeURIComponent(query.trim())}` : ""}`,
      )
        .then((response) => {
          if (!cancelled) setUsers(response.users);
        })
        .catch(() => {
          if (!cancelled) setUsers([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 180);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query]);

  return { users, loading };
}

function UserRow({
  user,
  selected,
  onSelect,
  action,
}: {
  user: UserDirectoryRow;
  selected?: boolean;
  onSelect?: () => void;
  action?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={!onSelect}
      className={cn(
        "flex w-full items-center gap-3 border px-3 py-2 text-left transition",
        selected
          ? "border-accent/50 bg-accent/10"
          : "border-line bg-surface hover:border-line-strong",
        !onSelect && "cursor-default",
      )}
    >
      <Avatar name={user.username} accent={user.hasVault ? "#2dd4bf" : "#64748b"} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs text-slate-200">{user.username}</span>
        <span className="block font-mono text-[9px] uppercase tracking-[0.14em] text-slate-600">
          {user.hasVault ? "vault ready · instant access" : "no vault · send invite code"}
        </span>
      </span>
      {selected ? <Check className="h-4 w-4 text-accent" /> : action}
    </button>
  );
}

export function NewWorkspaceDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (workspaceId: string) => void;
}) {
  const { createWorkspace } = useFilespace();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<UserDirectoryRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{
    workspaceId: string;
    inviteCode: string | null;
    inviteLink: string | null;
    invitee: string | null;
  } | null>(null);
  const { users, loading } = useDirectory(open && !result, query);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const created = await createWorkspace({
        name,
        description,
        invitee: selected,
      });
      setResult({
        workspaceId: created.workspaceId,
        inviteCode: created.inviteCode,
        inviteLink: created.inviteLink,
        invitee: selected?.username ?? null,
      });
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "Could not create workspace.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={result ? "Workspace created" : "New shared workspace"}
      subtitle={
        result
          ? "The workspace key exists only in your browsers. Nothing readable was sent to the server."
          : "Pick one person to share with. You can invite more later."
      }
      width="max-w-2xl"
      footer={
        result ? (
          <button
            type="button"
            onClick={() => {
              onCreated(result.workspaceId);
              onClose();
            }}
            className={primaryButtonClass}
          >
            Open workspace
          </button>
        ) : (
          <>
            <button type="button" onClick={onClose} className={secondaryButtonClass}>
              Cancel
            </button>
            <button
              type="submit"
              form="new-workspace-form"
              disabled={busy || name.trim().length === 0}
              className={primaryButtonClass}
            >
              {busy ? <Spinner /> : <ShieldCheck className="h-4 w-4" />}
              {busy ? "Wrapping keys…" : "Create encrypted workspace"}
            </button>
          </>
        )
      }
    >
      {result ? (
        <div className="space-y-4">
          <div className="flex items-center gap-2 border border-ok/30 bg-ok/5 p-3 text-xs text-ok">
            <Check className="h-4 w-4" />
            {result.inviteCode
              ? `Workspace created. ${result.invitee} has no vault yet, so send them the one-time invite below.`
              : `Workspace created${result.invitee ? ` and shared with ${result.invitee}` : ""}.`}
          </div>

          {result.inviteCode ? (
            <>
              <div className="border border-line bg-surface-soft p-4">
                <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-slate-500">
                  One-time invite code
                </div>
                <div className="mt-2 break-all font-mono text-lg tracking-[0.08em] text-accent">
                  {result.inviteCode}
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <CopyButton value={result.inviteCode} label="Copy code" />
                  {result.inviteLink ? (
                    <CopyButton value={result.inviteLink} label="Copy invite link" />
                  ) : null}
                </div>
              </div>
              <p className="text-[11px] leading-relaxed text-slate-500">
                Send the link or code through a different channel (Signal, in person, etc.).
                The code decrypts the workspace key once and is not stored by the server. It
                expires automatically.
              </p>
            </>
          ) : null}

          {result.inviteLink ? (
            <div className="border border-line bg-surface-soft p-3">
              <div className="font-mono text-[9px] uppercase tracking-[0.18em] text-slate-500">
                Invite link (code stays in the URL fragment)
              </div>
              <div className="mt-1 break-all font-mono text-[10px] text-slate-400">
                {result.inviteLink}
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <form id="new-workspace-form" onSubmit={onSubmit} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Workspace name">
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                className={inputClass}
                placeholder="Shared archive"
                autoFocus
                maxLength={80}
              />
            </Field>
            <Field label="Description (optional)">
              <input
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                className={inputClass}
                placeholder="Photos, documents, backups…"
                maxLength={160}
              />
            </Field>
          </div>

          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-slate-500">
                Share with
              </span>
              {selected ? (
                <button
                  type="button"
                  onClick={() => setSelected(null)}
                  className="font-mono text-[10px] text-slate-500 hover:text-slate-200"
                >
                  clear
                </button>
              ) : null}
            </div>
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className={cn(inputClass, "mb-2")}
              placeholder="Search accounts…"
            />
            <div className="max-h-52 space-y-1.5 overflow-y-auto pr-0.5">
              <UserRow
                user={{
                  id: "self-only",
                  username: "Just me for now",
                  hasVault: true,
                  publicKey: null,
                }}
                selected={selected === null}
                onSelect={() => setSelected(null)}
              />
              {loading ? (
                <div className="flex items-center gap-2 px-3 py-4 text-xs text-slate-500">
                  <Spinner /> Loading accounts…
                </div>
              ) : users.length === 0 ? (
                <div className="border border-line bg-surface px-3 py-4 text-xs text-slate-500">
                  No other accounts found.
                </div>
              ) : (
                users.map((user) => (
                  <UserRow
                    key={user.id}
                    user={user}
                    selected={selected?.id === user.id}
                    onSelect={() => setSelected(user)}
                  />
                ))
              )}
            </div>
          </div>

          {error ? (
            <div className="flex items-start gap-2 border border-danger/30 bg-danger/10 p-2.5 text-xs text-danger">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          ) : null}
        </form>
      )}
    </Modal>
  );
}

export function InviteDialog({
  open,
  onClose,
  workspace,
}: {
  open: boolean;
  onClose: () => void;
  workspace: WorkspaceView | null;
}) {
  const { inviteUser } = useFilespace();
  const [query, setQuery] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{
    username: string;
    mode: "member" | "code";
    code: string | null;
    link: string | null;
  } | null>(null);
  const { users, loading } = useDirectory(open, query);

  async function invite(user: UserDirectoryRow) {
    if (!workspace) return;
    setBusyId(user.id);
    setError(null);
    try {
      const response = await inviteUser(workspace.id, user);
      setResult({
        username: user.username,
        mode: response.mode,
        code: response.inviteCode,
        link: response.inviteLink,
      });
    } catch (inviteError) {
      setError(inviteError instanceof Error ? inviteError.message : "Could not invite user.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Invite someone"
      subtitle={
        workspace
          ? `Add a member to “${workspace.metadata.name}”. They receive only a key envelope the server cannot open.`
          : undefined
      }
      footer={
        <button type="button" onClick={onClose} className={secondaryButtonClass}>
          Close
        </button>
      }
    >
      {result ? (
        <div className="space-y-4">
          <div className="flex items-center gap-2 border border-ok/30 bg-ok/5 p-3 text-xs text-ok">
            <Check className="h-4 w-4" />
            {result.mode === "member"
              ? `${result.username} was added with a wrapped workspace key.`
              : `${result.username} has no vault yet. Send them this one-time code.`}
          </div>
          {result.code ? (
            <div className="border border-line bg-surface-soft p-4">
              <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-slate-500">
                One-time invite code
              </div>
              <div className="mt-2 break-all font-mono text-lg tracking-[0.08em] text-accent">
                {result.code}
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <CopyButton value={result.code} label="Copy code" />
                {result.link ? <CopyButton value={result.link} label="Copy link" /> : null}
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="space-y-3">
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className={inputClass}
            placeholder="Search accounts…"
            autoFocus
          />
          <div className="max-h-64 space-y-1.5 overflow-y-auto pr-0.5">
            {loading ? (
              <div className="flex items-center gap-2 px-3 py-4 text-xs text-slate-500">
                <Spinner /> Loading accounts…
              </div>
            ) : users.length === 0 ? (
              <div className="border border-line bg-surface px-3 py-4 text-xs text-slate-500">
                No accounts found.
              </div>
            ) : (
              users.map((user) => (
                <UserRow
                  key={user.id}
                  user={user}
                  onSelect={() => void invite(user)}
                  action={
                    busyId === user.id ? (
                      <Spinner />
                    ) : (
                      <UserPlus className="h-4 w-4 text-slate-500" />
                    )
                  }
                />
              ))
            )}
          </div>
          {error ? (
            <div className="border border-danger/30 bg-danger/10 p-2.5 text-xs text-danger">
              {error}
            </div>
          ) : null}
        </div>
      )}
    </Modal>
  );
}

export function WorkspaceSettingsDialog({
  open,
  onClose,
  workspace,
  onDeleted,
}: {
  open: boolean;
  onClose: () => void;
  workspace: WorkspaceView | null;
  onDeleted: () => void;
}) {
  const { payload, removeMember, deleteWorkspace } = useFilespace();
  const [detail, setDetail] = useState<WorkspaceDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);

  useEffect(() => {
    if (!workspace) return;
    let cancelled = false;
    void (async () => {
      await Promise.resolve();
      if (cancelled) return;
      setLoading(true);
      setError(null);
      try {
        const response = await fsJson<WorkspaceDetail>(
          `/api/filespace/workspaces/${workspace.id}`,
        );
        if (!cancelled) setDetail(response);
      } catch (requestError) {
        if (!cancelled) {
          setError(
            requestError instanceof Error
              ? requestError.message
              : "Could not load members.",
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspace]);

  const isOwner = useMemo(
    () => workspace?.role === "owner" || workspace?.creator.id === payload?.user.id,
    [payload, workspace],
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Workspace access"
      subtitle="Who can unwrap this workspace key."
      footer={
        <button type="button" onClick={onClose} className={secondaryButtonClass}>
          Close
        </button>
      }
    >
      {loading ? (
        <div className="flex items-center gap-2 py-6 text-xs text-slate-500">
          <Spinner /> Loading members…
        </div>
      ) : detail ? (
        <div className="space-y-5">
          <div className="space-y-1.5">
            {detail.members.map((member) => (
              <div
                key={member.userId}
                className="flex items-center gap-3 border border-line bg-surface px-3 py-2"
              >
                <Avatar name={member.username} accent={member.role === "owner" ? "#a78bfa" : undefined} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs text-slate-200">{member.username}</div>
                  <div className="font-mono text-[9px] uppercase tracking-[0.14em] text-slate-600">
                    {member.role === "owner" ? "owner" : "member"} · joined{" "}
                    {new Date(member.joinedAt).toLocaleDateString()}
                  </div>
                </div>
                {member.userId === payload?.user.id ? (
                  <span className="font-mono text-[9px] text-slate-600">you</span>
                ) : isOwner ? (
                  <button
                    type="button"
                    disabled={busyId === member.userId}
                    onClick={async () => {
                      if (!workspace) return;
                      setBusyId(member.userId);
                      setError(null);
                      try {
                        await removeMember(workspace.id, member.userId);
                        const refreshed = await fsJson<WorkspaceDetail>(
                          `/api/filespace/workspaces/${workspace.id}`,
                        );
                        setDetail(refreshed);
                      } catch (removeError) {
                        setError(
                          removeError instanceof Error
                            ? removeError.message
                            : "Could not remove member.",
                        );
                      } finally {
                        setBusyId(null);
                      }
                    }}
                    className="font-mono text-[10px] text-danger/80 hover:text-danger"
                  >
                    {busyId === member.userId ? "removing…" : "remove"}
                  </button>
                ) : null}
              </div>
            ))}
          </div>

          {detail.invites.length > 0 ? (
            <div>
              <div className="mb-2 font-mono text-[10px] uppercase tracking-[0.18em] text-slate-500">
                Pending invite codes
              </div>
              <div className="space-y-1.5">
                {detail.invites.map((invite) => (
                  <div
                    key={invite.id}
                    className="flex items-center gap-3 border border-warn/20 bg-warn/5 px-3 py-2"
                  >
                    <Avatar name={invite.username} accent="#fbbf24" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs text-slate-200">{invite.username}</div>
                      <div className="font-mono text-[9px] text-slate-600">
                        expires {new Date(invite.expiresAt).toLocaleDateString()}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        await fsJson(`/api/filespace/invites/${invite.id}`, {
                          method: "DELETE",
                        }).catch(() => undefined);
                        if (workspace) {
                          const refreshed = await fsJson<WorkspaceDetail>(
                            `/api/filespace/workspaces/${workspace.id}`,
                          ).catch(() => null);
                          if (refreshed) setDetail(refreshed);
                        }
                      }}
                      className="font-mono text-[10px] text-slate-500 hover:text-danger"
                    >
                      revoke
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          <div className="border border-warn/25 bg-warn/5 p-3 text-[10px] leading-relaxed text-warn/90">
            <div className="mb-1 flex items-center gap-1.5 font-medium">
              <ShieldAlert className="h-3.5 w-3.5" /> Removing a member cannot unshare what they
              already downloaded.
            </div>
            The workspace key is client-side; an ex-member may have cached it. Create a new
            workspace for a clean break, or rotate keys before adding sensitive material.
          </div>

          {error ? (
            <div className="border border-danger/30 bg-danger/10 p-2.5 text-xs text-danger">
              {error}
            </div>
          ) : null}

          {isOwner ? (
            <div className="border-t border-line pt-4">
              {confirmDelete ? (
                <div className="space-y-2">
                  <div className="text-[11px] text-danger">
                    Delete “{workspace?.metadata.name}” for everyone, including all encrypted
                    file versions? This cannot be undone.
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      className={dangerButtonClass}
                      disabled={busyId === "delete"}
                      onClick={async () => {
                        if (!workspace) return;
                        setBusyId("delete");
                        setError(null);
                        try {
                          await deleteWorkspace(workspace.id);
                          onDeleted();
                          onClose();
                        } catch (deleteError) {
                          setError(
                            deleteError instanceof Error
                              ? deleteError.message
                              : "Could not delete the workspace.",
                          );
                        } finally {
                          setBusyId(null);
                        }
                      }}
                    >
                      {busyId === "delete" ? <Spinner /> : <Trash2 className="h-3.5 w-3.5" />}
                      Delete permanently
                    </button>
                    <button
                      type="button"
                      className={secondaryButtonClass}
                      onClick={() => setConfirmDelete(false)}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="font-mono text-[10px] text-danger/80 hover:text-danger"
                >
                  Delete this workspace…
                </button>
              )}
            </div>
          ) : (
            <div className="border-t border-line pt-4">
              {confirmLeave ? (
                <div className="space-y-2">
                  <div className="text-[11px] text-slate-400">
                    Leave “{workspace?.metadata.name}”? Your access to this workspace key ends
                    here, but the owner keeps the files.
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      className={dangerButtonClass}
                      disabled={busyId === "leave"}
                      onClick={async () => {
                        if (!workspace || !payload) return;
                        setBusyId("leave");
                        setError(null);
                        try {
                          await removeMember(workspace.id, payload.user.id);
                          onDeleted();
                          onClose();
                        } catch (leaveError) {
                          setError(
                            leaveError instanceof Error
                              ? leaveError.message
                              : "Could not leave the workspace.",
                          );
                        } finally {
                          setBusyId(null);
                        }
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" /> Leave workspace
                    </button>
                    <button
                      type="button"
                      className={secondaryButtonClass}
                      onClick={() => setConfirmLeave(false)}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmLeave(true)}
                  className="font-mono text-[10px] text-slate-500 hover:text-danger"
                >
                  Leave this workspace…
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="py-6 text-xs text-slate-500">Could not load workspace members.</div>
      )}
    </Modal>
  );
}

export function RenameDialog({
  open,
  onClose,
  title,
  initial,
  label = "Name",
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  initial: string;
  label?: string;
  onSubmit: (value: string) => Promise<void>;
}) {
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit(value.trim());
      onClose();
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "Could not rename.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      footer={
        <>
          <button type="button" onClick={onClose} className={secondaryButtonClass}>
            Cancel
          </button>
          <button
            type="submit"
            form="rename-form"
            disabled={busy || value.trim().length === 0}
            className={primaryButtonClass}
          >
            {busy ? <Spinner /> : <Check className="h-4 w-4" />}
            Save
          </button>
        </>
      }
    >
      <form id="rename-form" onSubmit={submit} className="space-y-3">
        <Field label={label}>
          <input
            value={value}
            onChange={(event) => setValue(event.target.value)}
            className={inputClass}
            autoFocus
            maxLength={160}
          />
        </Field>
        {error ? (
          <div className="border border-danger/30 bg-danger/10 p-2.5 text-xs text-danger">
            {error}
          </div>
        ) : null}
      </form>
    </Modal>
  );
}

export function ConfirmDialog({
  open,
  onClose,
  title,
  description,
  confirmLabel,
  onConfirm,
  danger = true,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
  danger?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      footer={
        <>
          <button type="button" onClick={onClose} className={secondaryButtonClass}>
            Cancel
          </button>
          <button
            type="button"
            disabled={busy}
            className={danger ? dangerButtonClass : primaryButtonClass}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await onConfirm();
                onClose();
              } catch (confirmError) {
                setError(
                  confirmError instanceof Error ? confirmError.message : "The action failed.",
                );
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? <Spinner /> : <Trash2 className="h-3.5 w-3.5" />}
            {confirmLabel}
          </button>
        </>
      }
    >
      <p className="text-xs leading-relaxed text-slate-400">{description}</p>
      {error ? (
        <div className="mt-3 border border-danger/30 bg-danger/10 p-2.5 text-xs text-danger">
          {error}
        </div>
      ) : null}
    </Modal>
  );
}

export function ChangePassphraseDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { changePassphrase } = useFilespace();
  const [oldPassphrase, setOldPassphrase] = useState("");
  const [newPassphrase, setNewPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    if (newPassphrase.length < 10) {
      setError("Use at least 10 characters for the new passphrase.");
      return;
    }
    if (newPassphrase !== confirm) {
      setError("The new passphrases do not match.");
      return;
    }
    setBusy(true);
    try {
      await changePassphrase(oldPassphrase, newPassphrase);
      setDone(true);
    } catch (submitError) {
      setError(
        submitError instanceof Error ? submitError.message : "Could not change the passphrase.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Vault passphrase"
      subtitle="Re-wraps the same identity key. Your workspaces stay intact."
      footer={
        done ? (
          <button type="button" onClick={onClose} className={primaryButtonClass}>
            Done
          </button>
        ) : (
          <>
            <button type="button" onClick={onClose} className={secondaryButtonClass}>
              Cancel
            </button>
            <button
              type="submit"
              form="change-passphrase-form"
              disabled={busy}
              className={primaryButtonClass}
            >
              {busy ? <Spinner /> : <KeyRound className="h-4 w-4" />}
              Update passphrase
            </button>
          </>
        )
      }
    >
      {done ? (
        <div className="flex items-center gap-2 border border-ok/30 bg-ok/5 p-3 text-xs text-ok">
          <Check className="h-4 w-4" /> Passphrase updated. The server still never saw either
          passphrase.
        </div>
      ) : (
        <form id="change-passphrase-form" onSubmit={submit} className="space-y-3">
          <Field label="Current passphrase">
            <input
              type="password"
              value={oldPassphrase}
              onChange={(event) => setOldPassphrase(event.target.value)}
              className={inputClass}
              autoFocus
              autoComplete="current-password"
            />
          </Field>
          <Field label="New passphrase">
            <input
              type="password"
              value={newPassphrase}
              onChange={(event) => setNewPassphrase(event.target.value)}
              className={inputClass}
              autoComplete="new-password"
            />
          </Field>
          <PasswordStrength value={newPassphrase} />
          <Field label="Confirm new passphrase">
            <input
              type="password"
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
              className={inputClass}
              autoComplete="new-password"
            />
          </Field>
          {error ? (
            <div className="border border-danger/30 bg-danger/10 p-2.5 text-xs text-danger">
              {error}
            </div>
          ) : null}
        </form>
      )}
    </Modal>
  );
}

export function AcceptInviteDialog({
  open,
  invite,
  initialCode,
  onClose,
  onAccepted,
}: {
  open: boolean;
  invite: InviteDto | null;
  initialCode?: string;
  onClose: () => void;
  onAccepted: (workspaceId: string) => void;
}) {
  const { acceptInvite } = useFilespace();
  const [code, setCode] = useState(initialCode ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!invite) return;
    setBusy(true);
    setError(null);
    try {
      const workspaceId = await acceptInvite(invite, code);
      onAccepted(workspaceId);
      onClose();
    } catch (acceptError) {
      setError(
        acceptError instanceof Error ? acceptError.message : "Could not accept the invitation.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Accept encrypted invitation"
      subtitle={
        invite
          ? `From ${invite.invitedBy.username}. The workspace name unlocks only after you enter the code.`
          : undefined
      }
      footer={
        <>
          <button type="button" onClick={onClose} className={secondaryButtonClass}>
            Not now
          </button>
          <button
            type="submit"
            form="accept-invite-form"
            disabled={busy || code.replace(/[^A-Za-z0-9]/g, "").length < 12}
            className={primaryButtonClass}
          >
            {busy ? <Spinner /> : <LockKeyhole className="h-4 w-4" />}
            Unwrap & accept
          </button>
        </>
      }
    >
      <form id="accept-invite-form" onSubmit={submit} className="space-y-3">
        <Field label="One-time invite code">
          <input
            value={code}
            onChange={(event) => setCode(event.target.value)}
            className={cn(inputClass, "font-mono tracking-[0.08em]")}
            placeholder="XXXX-XXXX-XXXX-XXXX-XXXX"
            autoFocus
          />
        </Field>
        <div className="flex items-center gap-2 border border-line bg-surface-soft p-2.5 font-mono text-[10px] text-slate-500">
          <Link2 className="h-3.5 w-3.5 text-accent" />
          The code derives the workspace key in your browser. It is never sent to the server.
        </div>
        {error ? (
          <div className="border border-danger/30 bg-danger/10 p-2.5 text-xs text-danger">
            {error}
          </div>
        ) : null}
      </form>
    </Modal>
  );
}

export function PendingInvitesDialog({
  open,
  onClose,
  onAccept,
}: {
  open: boolean;
  onClose: () => void;
  onAccept: (invite: InviteDto) => void;
}) {
  const { invites, declineInvite } = useFilespace();
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Invitations"
      subtitle="These are encrypted with one-time codes. Ask the sender for the code."
      footer={
        <button type="button" onClick={onClose} className={secondaryButtonClass}>
          Close
        </button>
      }
    >
      {invites.length === 0 ? (
        <div className="py-6 text-center text-xs text-slate-500">No pending invitations.</div>
      ) : (
        <div className="space-y-2">
          {invites.map((invite) => (
            <div key={invite.id} className="border border-line bg-surface p-3">
              <div className="flex items-center gap-2">
                <Users className="h-4 w-4 text-accent" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs text-slate-200">
                    Encrypted workspace from {invite.invitedBy.username}
                  </div>
                  <div className="font-mono text-[9px] text-slate-600">
                    {invite.memberCount} member{invite.memberCount === 1 ? "" : "s"} · expires{" "}
                    {new Date(invite.expiresAt).toLocaleDateString()}
                  </div>
                </div>
              </div>
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  className={primaryButtonClass}
                  onClick={() => {
                    onAccept(invite);
                    onClose();
                  }}
                >
                  Enter code
                </button>
                <button
                  type="button"
                  className={secondaryButtonClass}
                  onClick={() => void declineInvite(invite.id)}
                >
                  Decline
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

export function CreateFolderDialog({
  open,
  onClose,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  onSubmit: (name: string) => Promise<void>;
}) {
  return (
    <RenameDialog
      open={open}
      onClose={onClose}
      title="New folder"
      initial=""
      label="Folder name"
      onSubmit={async (name) => {
        if (!name) throw new Error("The folder name cannot be empty.");
        await onSubmit(name);
      }}
    />
  );
}

export function FolderIconBadge() {
  return (
    <span className="inline-flex h-8 w-8 items-center justify-center border border-warn/30 bg-warn/10 text-warn">
      <FolderPlus className="h-4 w-4" />
    </span>
  );
}
