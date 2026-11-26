"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  Check,
  FolderLock,
  KeyRound,
  LockKeyhole,
  Menu,
  MessageSquare,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Users,
  X,
} from "lucide-react";

import { formatBytes } from "@/lib/filespace/crypto";
import { EntryBrowser } from "@/components/filespace/entry-browser";
import { VaultGate } from "@/components/filespace/vault-gate";
import {
  AcceptInviteDialog,
  ChangePassphraseDialog,
  NewWorkspaceDialog,
  PendingInvitesDialog,
} from "@/components/filespace/dialogs";
import {
  Avatar,
  EmptyState,
  Spinner,
  primaryButtonClass,
  secondaryButtonClass,
} from "@/components/filespace/ui-bits";
import {
  FilespaceProvider,
  useFilespace,
} from "@/components/filespace/use-filespace";
import type { InviteDto } from "@/components/filespace/types";
import { cn } from "@/lib/ui";

type Notice = { kind: "ok" | "error"; message: string };

function FilespaceShell() {
  const {
    status,
    payload,
    workspaces,
    invites,
    activeWorkspace,
    activeWorkspaceId,
    setActiveWorkspaceId,
    lock,
    error,
    clearError,
    refreshInvites,
    refresh,
  } = useFilespace();

  const [newWorkspaceOpen, setNewWorkspaceOpen] = useState(false);
  const [pendingOpen, setPendingOpen] = useState(false);
  const [passphraseOpen, setPassphraseOpen] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [acceptTarget, setAcceptTarget] = useState<{ invite: InviteDto; code: string } | null>(
    null,
  );
  const [notice, setNotice] = useState<Notice | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handledHashRef = useRef(false);
  // Number of refresh attempts made for an invite id present in the URL but not
  // yet in the list (accepted/expired/revoked, or the wrong account opening the
  // link). Bounded so the effect cannot loop forever refetching.
  const inviteRefreshAttemptsRef = useRef(0);

  useEffect(() => {
    return () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!notice) return;
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 4200);
    return () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    };
  }, [notice]);

  // Invitation links keep the one-time code in the URL fragment so it is
  // never sent to the server. Resolve it once the vault is unlocked and the
  // invite list has loaded.
  useEffect(() => {
    if (status !== "unlocked" || handledHashRef.current) return;
    if (typeof window === "undefined") return;
    const raw = window.location.hash.replace(/^#/, "");
    if (!raw) {
      handledHashRef.current = true;
      return;
    }
    const params = new URLSearchParams(raw);
    const inviteId = params.get("invite");
    const code = params.get("code") ?? "";
    if (!inviteId) {
      handledHashRef.current = true;
      return;
    }
    const invite = invites.find((item) => item.id === inviteId);
    if (!invite) {
      // One bounded retry: the invite may simply not have loaded yet. If it is
      // still missing (already accepted/expired/revoked, or a different
      // account), stop instead of refetching in an endless loop.
      if (inviteRefreshAttemptsRef.current < 2) {
        inviteRefreshAttemptsRef.current += 1;
        void refreshInvites().catch(() => undefined);
        return;
      }
      handledHashRef.current = true;
      window.history.replaceState(null, "", window.location.pathname);
      return;
    }
    handledHashRef.current = true;
    const target = { invite, code };
    queueMicrotask(() => setAcceptTarget(target));
    window.history.replaceState(null, "", window.location.pathname);
  }, [invites, refreshInvites, status]);

  const totalBytes = useMemo(
    () => workspaces.reduce((sum, workspace) => sum + workspace.bytes, 0),
    [workspaces],
  );

  if (status === "loading") {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="flex items-center gap-3 font-mono text-[10px] uppercase tracking-[0.2em] text-slate-500">
          <Spinner /> opening encrypted vault…
        </div>
      </div>
    );
  }

  if (status === "disabled" || status === "error") {
    return (
      <div className="flex min-h-screen items-center justify-center px-4">
        <div className="w-full max-w-md border border-line-strong bg-surface p-6 text-center">
          <ShieldAlert className="mx-auto h-8 w-8 text-danger" />
          <h1 className="mt-3 font-display text-lg font-semibold text-white">
            Filespace unavailable
          </h1>
          <p className="mt-2 text-xs leading-relaxed text-slate-500">
            {error ?? "The filespace service could not be reached."}
          </p>
          <button
            type="button"
            onClick={() => void refresh()}
            className={cn(primaryButtonClass, "mt-4")}
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (status !== "unlocked") {
    return <VaultGate />;
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-line bg-surface/80 px-4 backdrop-blur">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setMobileSidebarOpen(true)}
            className="border border-line bg-surface p-1.5 text-slate-400 lg:hidden"
            aria-label="Open workspace list"
          >
            <Menu className="h-4 w-4" />
          </button>
          <Link href="/chat/new-chat" className="group flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center border border-accent/30 bg-accent/10 text-accent">
              <FolderLock className="h-4 w-4" />
            </span>
            <span>
              <span className="block font-display text-sm font-semibold leading-tight text-white">
                Filespace
              </span>
              <span className="block font-mono text-[8px] uppercase tracking-[0.22em] text-slate-600">
                encrypted shared files
              </span>
            </span>
          </Link>
        </div>

        <div className="flex items-center gap-2">
          <div className="hidden items-center gap-1.5 border border-accent/25 bg-accent/5 px-2 py-1 font-mono text-[9px] uppercase tracking-[0.14em] text-accent sm:flex">
            <ShieldCheck className="h-3 w-3" /> vault unlocked
          </div>
          <div className="hidden items-center gap-2 border border-line bg-surface px-2 py-1 md:flex">
            <Avatar name={payload?.user.username ?? "?"} accent="#2dd4bf" size={22} />
            <span className="font-mono text-[10px] text-slate-400">
              {payload?.user.username}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setPassphraseOpen(true)}
            className="inline-flex h-8 items-center gap-1.5 border border-line bg-surface px-2.5 text-xs text-slate-400 transition hover:border-line-strong hover:text-white"
            title="Change vault passphrase"
          >
            <KeyRound className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Passphrase</span>
          </button>
          <button
            type="button"
            onClick={lock}
            className="inline-flex h-8 items-center gap-1.5 border border-line bg-surface px-2.5 text-xs text-slate-400 transition hover:border-danger/40 hover:text-danger"
            title="Lock the vault and clear keys from memory"
          >
            <LockKeyhole className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Lock</span>
          </button>
          <Link
            href="/chat/new-chat"
            className="inline-flex h-8 items-center gap-1.5 border border-line bg-surface px-2.5 text-xs text-slate-400 transition hover:border-line-strong hover:text-white"
            title="Back to chats"
          >
            <MessageSquare className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Chats</span>
          </Link>
        </div>
      </header>

      {payload?.user.isGuest ? (
        <div className="border-b border-warn/25 bg-warn/5 px-4 py-2 text-[10px] text-warn md:px-6">
          Accounts are disabled on this server. Sharing requires two accounts.
        </div>
      ) : null}

      {error ? (
        <div className="flex items-center justify-between gap-3 border-b border-danger/25 bg-danger/10 px-4 py-2 text-xs text-danger md:px-6">
          <span>{error}</span>
          <button type="button" onClick={clearError} aria-label="Dismiss" className="text-danger/70 hover:text-danger">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1">
        {mobileSidebarOpen ? (
          <button
            type="button"
            aria-label="Close workspace list"
            className="fixed inset-0 z-40 bg-slate-950/60 backdrop-blur-sm lg:hidden"
            onClick={() => setMobileSidebarOpen(false)}
          />
        ) : null}

        <aside
          className={cn(
            "flex w-72 shrink-0 flex-col border-r border-line bg-surface",
            mobileSidebarOpen
              ? "fixed inset-y-0 left-0 z-50 w-80"
              : "hidden lg:flex",
          )}
        >
          <div className="flex items-center justify-between border-b border-line px-3 py-3">
            <div className="font-mono text-[9px] uppercase tracking-[0.2em] text-slate-500">
              Workspaces
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setNewWorkspaceOpen(true)}
                className="inline-flex items-center gap-1 border border-accent/30 bg-accent/10 px-2 py-1 font-mono text-[9px] uppercase tracking-[0.14em] text-accent transition hover:bg-accent/20"
              >
                <Sparkles className="h-3 w-3" /> New
              </button>
              <button
                type="button"
                onClick={() => setMobileSidebarOpen(false)}
                className="p-1.5 text-slate-500 hover:text-white lg:hidden"
                aria-label="Close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {workspaces.length === 0 ? (
              <div className="border border-dashed border-line p-4 text-center">
                <FolderLock className="mx-auto h-6 w-6 text-slate-600" />
                <p className="mt-2 text-[11px] leading-relaxed text-slate-500">
                  No workspaces yet.
                </p>
                <button
                  type="button"
                  onClick={() => setNewWorkspaceOpen(true)}
                  className={cn(primaryButtonClass, "mt-3 w-full")}
                >
                  Create workspace
                </button>
              </div>
            ) : (
              <div className="space-y-1">
                {workspaces.map((workspace) => {
                  const active = workspace.id === activeWorkspaceId;
                  return (
                    <button
                      key={workspace.id}
                      type="button"
                      onClick={() => {
                        setActiveWorkspaceId(workspace.id);
                        setMobileSidebarOpen(false);
                      }}
                      className={cn(
                        "group flex w-full items-center gap-2.5 border px-2.5 py-2 text-left transition",
                        active
                          ? "border-accent/35 bg-accent/5"
                          : "border-transparent hover:border-line hover:bg-surface-soft",
                      )}
                    >
                      <span
                        className="h-7 w-1 shrink-0"
                        style={{ background: workspace.accent }}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs text-slate-200">
                          {workspace.metadata.name}
                        </span>
                        <span className="mt-0.5 flex items-center gap-1.5 font-mono text-[8px] uppercase tracking-[0.12em] text-slate-600">
                          <Users className="h-2.5 w-2.5" />
                          {workspace.memberCount}
                          <span>·</span>
                          {formatBytes(workspace.bytes)}
                        </span>
                      </span>
                      <Avatar
                        name={workspace.creator.username}
                        accent={workspace.accent}
                        size={22}
                      />
                    </button>
                  );
                })}
              </div>
            )}

            {invites.length > 0 ? (
              <button
                type="button"
                onClick={() => setPendingOpen(true)}
                className="mt-3 flex w-full items-center gap-2 border border-warn/30 bg-warn/5 px-2.5 py-2 text-left transition hover:bg-warn/10"
              >
                <span className="flex h-6 w-6 items-center justify-center border border-warn/30 bg-warn/10 font-mono text-[10px] text-warn">
                  {invites.length}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[11px] text-warn">Pending invitations</span>
                  <span className="block font-mono text-[8px] uppercase tracking-[0.12em] text-warn/60">
                    one-time codes
                  </span>
                </span>
              </button>
            ) : null}
          </div>

          <div className="border-t border-line p-3">
            <div className="flex items-center justify-between font-mono text-[9px] text-slate-600">
              <span className="inline-flex items-center gap-1">
                <ShieldCheck className="h-3 w-3 text-accent/70" /> server-blind
              </span>
              <span>{formatBytes(totalBytes)}</span>
            </div>
            <div className="mt-2 border border-line bg-surface-soft p-2 font-mono text-[8px] leading-relaxed text-slate-600">
              Keys stay in this tab. Auto-locks after 30 minutes.
            </div>
          </div>
        </aside>

        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          {activeWorkspace ? (
            <EntryBrowser
              key={activeWorkspace.id}
              workspace={activeWorkspace}
              onWorkspaceDeleted={() => setActiveWorkspaceId(null)}
            />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center">
              <EmptyState
                icon={<FolderLock className="h-9 w-9" />}
                title="Open a private shared room"
                description="Choose a workspace on the left or create one."
                action={
                  <div className="flex flex-wrap justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => setNewWorkspaceOpen(true)}
                      className={primaryButtonClass}
                    >
                      <Sparkles className="h-3.5 w-3.5" /> New workspace
                    </button>
                    {invites.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => setPendingOpen(true)}
                        className={secondaryButtonClass}
                      >
                        Review invitations ({invites.length})
                      </button>
                    ) : null}
                  </div>
                }
              />
            </div>
          )}
        </main>
      </div>

      {newWorkspaceOpen ? (
        <NewWorkspaceDialog
          open
          onClose={() => setNewWorkspaceOpen(false)}
          onCreated={(workspaceId) => {
            setActiveWorkspaceId(workspaceId);
            setMobileSidebarOpen(false);
          }}
        />
      ) : null}

      {pendingOpen ? (
        <PendingInvitesDialog
          open
          onClose={() => setPendingOpen(false)}
          onAccept={(invite) => setAcceptTarget({ invite, code: "" })}
        />
      ) : null}

      {acceptTarget ? (
        <AcceptInviteDialog
          open
          invite={acceptTarget.invite}
          initialCode={acceptTarget.code}
          onClose={() => setAcceptTarget(null)}
          onAccepted={(workspaceId) => {
            setActiveWorkspaceId(workspaceId);
            setNotice({ kind: "ok", message: "Invitation accepted. Workspace key unwrapped." });
          }}
        />
      ) : null}

      {passphraseOpen ? (
        <ChangePassphraseDialog open onClose={() => setPassphraseOpen(false)} />
      ) : null}

      {notice ? (
        <div className="pointer-events-none fixed bottom-5 left-1/2 z-[100] -translate-x-1/2">
          <div
            className={cn(
              "animate-rise-in flex items-center gap-2 border px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] shadow-2xl",
              notice.kind === "ok"
                ? "border-ok/40 bg-ok/10 text-ok"
                : "border-danger/40 bg-danger/10 text-danger",
            )}
          >
            {notice.kind === "ok" ? <Check className="h-3.5 w-3.5" /> : <ShieldAlert className="h-3.5 w-3.5" />}
            {notice.message}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function FilespaceApp() {
  return (
    <FilespaceProvider>
      <FilespaceShell />
    </FilespaceProvider>
  );
}
