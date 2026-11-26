"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import {
  createFilespaceId,
  createVaultIdentity,
  decryptEntryMetadata,
  decryptEventMessage,
  decryptStreamToBlob,
  decryptWorkspaceMetadata,
  encryptEntryMetadata,
  encryptEventMessage,
  encryptFileToBlob,
  encryptWorkspaceMetadata,
  generateFileKey,
  generateInviteCode,
  formatBytes,
  generateWorkspaceKey,
  inviteKeyInfo,
  rewrapVaultIdentity,
  unlockVaultIdentity,
  unwrapFileKey,
  unwrapWorkspaceKey,
  unwrapWorkspaceKeyWithCode,
  wrapFileKey,
  wrapWorkspaceKeyForMember,
  wrapWorkspaceKeyWithCode,
  type EntryMetadata,
  type WorkspaceMetadata,
} from "@/lib/filespace/crypto";
import {
  FilespaceApiError,
  fsDownloadStream,
  fsJson,
  fsUpload,
  safeFileName,
  saveBlob,
} from "@/components/filespace/api";
import { stripMetadata } from "@/lib/filespace/metadata";
import type {
  EntryDto,
  EntryView,
  EventDto,
  InviteDto,
  UploadProgress,
  UserDirectoryRow,
  VaultPayload,
  VersionDto,
  WorkspaceSummary,
  WorkspaceView,
} from "@/components/filespace/types";

const AUTO_LOCK_MS = 30 * 60 * 1000;

const ACCENTS = [
  "#2dd4bf",
  "#a78bfa",
  "#60a5fa",
  "#fb7185",
  "#fbbf24",
  "#34d399",
  "#f472b6",
  "#f97316",
];

export type FilespaceStatus =
  | "loading"
  | "setup"
  | "locked"
  | "unlocked"
  | "disabled"
  | "error";

export type CreateWorkspaceResult = {
  workspaceId: string;
  inviteCode: string | null;
  inviteId: string | null;
  inviteLink: string | null;
};

export type InviteUserResult = {
  mode: "member" | "code";
  inviteCode: string | null;
  inviteId: string | null;
  inviteLink: string | null;
};

export type LoadedEvents = EventDto & { message: string | null };

type FilespaceContextValue = {
  status: FilespaceStatus;
  payload: VaultPayload | null;
  workspaces: WorkspaceView[];
  invites: InviteDto[];
  activeWorkspace: WorkspaceView | null;
  activeWorkspaceId: string | null;
  error: string | null;
  autoLockMinutes: number;
  setActiveWorkspaceId: (workspaceId: string | null) => void;
  clearError: () => void;
  refresh: () => Promise<void>;
  createVault: (passphrase: string) => Promise<void>;
  unlock: (passphrase: string) => Promise<void>;
  lock: () => void;
  changePassphrase: (oldPassphrase: string, newPassphrase: string) => Promise<void>;
  createWorkspace: (input: {
    name: string;
    description?: string;
    invitee: UserDirectoryRow | null;
  }) => Promise<CreateWorkspaceResult>;
  renameWorkspace: (workspaceId: string, name: string) => Promise<void>;
  deleteWorkspace: (workspaceId: string) => Promise<void>;
  inviteUser: (workspaceId: string, user: UserDirectoryRow) => Promise<InviteUserResult>;
  acceptInvite: (invite: InviteDto, code: string) => Promise<string>;
  declineInvite: (inviteId: string) => Promise<void>;
  removeMember: (workspaceId: string, userId: string) => Promise<{ rekeyRecommended: boolean }>;
  listEntries: (
    workspaceId: string,
    parentId?: string | null,
    trash?: boolean,
  ) => Promise<{
    entries: EntryView[];
    ancestors: Array<{ id: string; name: string }>;
    parentId: string | null;
  }>;
  listAllEntries: (workspaceId: string) => Promise<EntryView[]>;
  createFolder: (workspaceId: string, parentId: string | null, name: string) => Promise<EntryView>;
  uploadFiles: (
    workspaceId: string,
    parentId: string | null,
    files: File[],
    handlers?: {
      onProgress?: (progress: UploadProgress) => void;
      signal?: AbortSignal;
    },
  ) => Promise<{ uploaded: EntryView[]; failed: Array<{ name: string; error: string }> }>;
  addVersion: (
    workspaceId: string,
    entry: EntryView,
    file: File,
    onProgress?: (processed: number, total: number) => void,
  ) => Promise<EntryView>;
  updateEntryMeta: (
    workspaceId: string,
    entry: EntryView,
    patch: Partial<EntryMetadata>,
  ) => Promise<EntryView>;
  moveEntry: (
    workspaceId: string,
    entry: EntryView,
    parentId: string | null,
  ) => Promise<EntryView>;
  trashEntry: (workspaceId: string, entry: EntryView) => Promise<void>;
  restoreEntry: (workspaceId: string, entry: EntryView) => Promise<void>;
  purgeEntry: (workspaceId: string, entry: EntryView) => Promise<void>;
  fetchVersions: (workspaceId: string, entryId: string) => Promise<VersionDto[]>;
  restoreVersion: (workspaceId: string, entryId: string, versionId: string) => Promise<void>;
  deleteVersion: (workspaceId: string, entryId: string, versionId: string) => Promise<void>;
  loadEntryBlob: (
    workspaceId: string,
    entry: EntryView,
    version?: VersionDto,
    onProgress?: (processed: number) => void,
  ) => Promise<{ blob: Blob; meta: EntryMetadata }>;
  downloadEntry: (workspaceId: string, entry: EntryView, version?: VersionDto) => Promise<void>;
  downloadEntryClean: (workspaceId: string, entry: EntryView) => Promise<void>;
  downloadZip: (
    workspaceId: string,
    entries: EntryView[],
    zipName?: string,
    onProgress?: (message: string) => void,
  ) => Promise<number>;
  loadEvents: (workspaceId: string) => Promise<LoadedEvents[]>;
  refreshInvites: () => Promise<void>;
};

const FilespaceContext = createContext<FilespaceContextValue | null>(null);

function accentFor(id: string): string {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
  }
  return ACCENTS[hash % ACCENTS.length];
}

function inviteLinkFor(inviteId: string, code: string): string {
  const origin =
    typeof window !== "undefined" && window.location.origin
      ? window.location.origin
      : "";
  return `${origin}/filespace#invite=${encodeURIComponent(inviteId)}&code=${encodeURIComponent(code)}`;
}

function fallbackMeta(kind: "folder" | "file"): EntryMetadata {
  return { v: 1, kind, name: "Unreadable entry" };
}

export function FilespaceProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<FilespaceStatus>("loading");
  const [payload, setPayload] = useState<VaultPayload | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceView[]>([]);
  const [invites, setInvites] = useState<InviteDto[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastActivity, setLastActivity] = useState(() => Date.now());

  const privateKeyRef = useRef<CryptoKey | null>(null);
  const workspaceKeysRef = useRef(new Map<string, Uint8Array>());

  const clearError = useCallback(() => setError(null), []);

  const requireKey = useCallback((workspaceId: string): Uint8Array => {
    const key = workspaceKeysRef.current.get(workspaceId);
    if (!key) {
      throw new Error("This workspace is locked. Unlock the vault again.");
    }
    return key;
  }, []);

  const refreshVault = useCallback(async (): Promise<VaultPayload | null> => {
    try {
      const data = await fsJson<VaultPayload>("/api/filespace/vault");
      setPayload(data);
      setStatus((current) => {
        if (current === "unlocked") return "unlocked";
        return data.hasVault ? "locked" : "setup";
      });
      setError(null);
      return data;
    } catch (requestError) {
      if (requestError instanceof FilespaceApiError && requestError.status === 404) {
        setStatus("disabled");
        setError("Filespace is disabled on this server.");
        return null;
      }
      setStatus("error");
      setError(
        requestError instanceof Error ? requestError.message : "Unable to load the filespace.",
      );
      return null;
    }
  }, []);

  const refreshWorkspaces = useCallback(
    async (privateKey?: CryptoKey, vaultPayload?: VaultPayload | null) => {
      const key = privateKey ?? privateKeyRef.current;
      if (!key) return;

      try {
        const [workspaceResponse, inviteResponse] = await Promise.all([
          fsJson<{ workspaces: WorkspaceSummary[] }>("/api/filespace/workspaces"),
          fsJson<{ invites: InviteDto[] }>("/api/filespace/invites"),
        ]);

        const nextViews: WorkspaceView[] = [];
        const nextKeys = new Map<string, Uint8Array>();

        for (const summary of workspaceResponse.workspaces) {
          try {
            const workspaceKey = await unwrapWorkspaceKey({
              envelope: summary.keyEnvelope.wrappedWorkspaceKey,
              privateKey: key,
              workspaceId: summary.id,
            });
            const metadata = await decryptWorkspaceMetadata(
              summary.encryptedMetadata,
              workspaceKey,
            );
            nextKeys.set(summary.id, workspaceKey);
            nextViews.push({
              ...summary,
              metadata,
              accent: metadata.accent ?? accentFor(summary.id),
              key: workspaceKey,
            });
          } catch {
            // A workspace whose key cannot be unwrapped (for example after an
            // identity reset) is skipped instead of breaking the whole list.
          }
        }

        nextViews.sort(
          (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
        );

        workspaceKeysRef.current = nextKeys;
        setWorkspaces(nextViews);
        setInvites(inviteResponse.invites);
        setActiveWorkspaceId((current) =>
          current && nextViews.some((view) => view.id === current)
            ? current
            : nextViews[0]?.id ?? null,
        );

        if (vaultPayload) {
          setPayload((current) => current ?? vaultPayload);
        }
      } catch (requestError) {
        setError(
          requestError instanceof Error
            ? requestError.message
            : "Unable to load your workspaces.",
        );
        throw requestError;
      }
    },
    [],
  );

  const unlock = useCallback(
    async (passphrase: string) => {
      const data = payload ?? (await refreshVault());
      if (!data?.vault) {
        throw new Error("No vault exists for this account yet.");
      }
      const privateKey = await unlockVaultIdentity({
        encryptedPrivateKey: data.vault.encryptedPrivateKey,
        passphrase,
        kdfSalt: data.vault.kdfSalt,
        kdfIterations: data.vault.kdfIterations,
      });
      privateKeyRef.current = privateKey;
      setStatus("unlocked");
      setLastActivity(Date.now());
      setError(null);
      await refreshWorkspaces(privateKey, data);
    },
    [payload, refreshVault, refreshWorkspaces],
  );

  const createVault = useCallback(
    async (passphrase: string) => {
      const generated = await createVaultIdentity(passphrase);
      await fsJson("/api/filespace/vault", {
        json: {
          publicKey: generated.publicKey,
          encryptedPrivateKey: generated.encryptedPrivateKey,
          kdfSalt: generated.kdfSalt,
          kdfIterations: generated.kdfIterations,
        },
      });

      const data = payload ?? (await refreshVault());
      const nextPayload: VaultPayload = {
        enabled: true,
        user: data?.user ?? { id: "", username: "", isGuest: false },
        hasVault: true,
        pendingInvites: data?.pendingInvites ?? 0,
        limits: data?.limits,
        vault: {
          publicKey: generated.publicKey,
          encryptedPrivateKey: generated.encryptedPrivateKey,
          kdfSalt: generated.kdfSalt,
          kdfIterations: generated.kdfIterations,
          createdAt: new Date().toISOString(),
        },
      };
      setPayload(nextPayload);

      const privateKey = await unlockVaultIdentity({
        encryptedPrivateKey: generated.encryptedPrivateKey,
        passphrase,
        kdfSalt: generated.kdfSalt,
        kdfIterations: generated.kdfIterations,
      });
      privateKeyRef.current = privateKey;
      setStatus("unlocked");
      setLastActivity(Date.now());
      await refreshWorkspaces(privateKey, nextPayload);
    },
    [payload, refreshVault, refreshWorkspaces],
  );

  const lock = useCallback(() => {
    privateKeyRef.current = null;
    workspaceKeysRef.current = new Map();
    setWorkspaces([]);
    setInvites([]);
    setActiveWorkspaceId(null);
    setStatus((current) => (current === "disabled" ? current : "locked"));
  }, []);

  const changePassphrase = useCallback(
    async (oldPassphrase: string, newPassphrase: string) => {
      const vault = payload?.vault;
      if (!vault) throw new Error("No vault exists for this account yet.");
      const rewrapped = await rewrapVaultIdentity({
        encryptedPrivateKey: vault.encryptedPrivateKey,
        oldPassphrase,
        oldKdfSalt: vault.kdfSalt,
        oldKdfIterations: vault.kdfIterations,
        newPassphrase,
      });
      await fsJson("/api/filespace/vault", {
        method: "PATCH",
        json: {
          encryptedPrivateKey: rewrapped.encryptedPrivateKey,
          kdfSalt: rewrapped.kdfSalt,
          kdfIterations: rewrapped.kdfIterations,
        },
      });
      setPayload((current) =>
        current
          ? {
              ...current,
              vault: current.vault
                ? {
                    ...current.vault,
                    encryptedPrivateKey: rewrapped.encryptedPrivateKey,
                    kdfSalt: rewrapped.kdfSalt,
                    kdfIterations: rewrapped.kdfIterations,
                  }
                : current.vault,
            }
          : current,
      );
    },
    [payload],
  );

  const createWorkspace = useCallback(
    async (input: { name: string; description?: string; invitee: UserDirectoryRow | null }) => {
      const vault = payload?.vault;
      const user = payload?.user;
      if (!vault || !user) throw new Error("Unlock your vault first.");
      const name = input.name.trim();
      if (!name) throw new Error("Give the workspace a name.");

      const workspaceId = createFilespaceId();
      const workspaceKey = generateWorkspaceKey();
      const metadata: WorkspaceMetadata = {
        v: 1,
        name,
        description: input.description?.trim() || undefined,
        accent: accentFor(workspaceId),
        createdAt: new Date().toISOString(),
      };
      const encryptedMetadata = await encryptWorkspaceMetadata(metadata, workspaceKey);

      const selfEnvelope = await wrapWorkspaceKeyForMember({
        workspaceKey,
        memberPublicKey: vault.publicKey,
        workspaceId,
      });
      const members: Array<{
        userId: string;
        wrappedWorkspaceKey: string;
      }> = [{ userId: user.id, wrappedWorkspaceKey: selfEnvelope }];

      let inviteCode: string | null = null;
      let invitePayload:
        | {
            userId: string;
            encryptedWorkspaceKey: string;
            kdfSalt: string;
            kdfIterations: number;
          }
        | null = null;

      if (input.invitee) {
        if (input.invitee.hasVault && input.invitee.publicKey) {
          const envelope = await wrapWorkspaceKeyForMember({
            workspaceKey,
            memberPublicKey: input.invitee.publicKey,
            workspaceId,
          });
          members.push({
            userId: input.invitee.id,
            wrappedWorkspaceKey: envelope,
          });
        } else {
          inviteCode = generateInviteCode();
          const inviteBlob = await wrapWorkspaceKeyWithCode({
            workspaceKey,
            code: inviteCode,
            workspaceId,
          });
          const info = inviteKeyInfo(inviteBlob);
          invitePayload = {
            userId: input.invitee.id,
            encryptedWorkspaceKey: inviteBlob,
            kdfSalt: info.salt,
            kdfIterations: info.iterations,
          };
        }
      }

      const response = await fsJson<{
        invite: { id: string; userId: string; expiresAt: string } | null;
      }>("/api/filespace/workspaces", {
        json: {
          id: workspaceId,
          encryptedMetadata,
          members,
          invite: invitePayload,
        },
      });

      workspaceKeysRef.current.set(workspaceId, workspaceKey);
      await refreshWorkspaces();

      return {
        workspaceId,
        inviteCode,
        inviteId: response.invite?.id ?? null,
        inviteLink:
          response.invite?.id && inviteCode
            ? inviteLinkFor(response.invite.id, inviteCode)
            : null,
      } satisfies CreateWorkspaceResult;
    },
    [payload, refreshWorkspaces],
  );

  const renameWorkspace = useCallback(
    async (workspaceId: string, name: string) => {
      const workspace = workspaces.find((view) => view.id === workspaceId);
      if (!workspace) throw new Error("Workspace not found.");
      const trimmed = name.trim();
      if (!trimmed) throw new Error("The workspace name cannot be empty.");
      const metadata: WorkspaceMetadata = {
        ...workspace.metadata,
        name: trimmed,
        accent: workspace.accent,
      };
      const encryptedMetadata = await encryptWorkspaceMetadata(
        metadata,
        requireKey(workspaceId),
      );
      await fsJson(`/api/filespace/workspaces/${workspaceId}`, {
        method: "PATCH",
        json: { encryptedMetadata },
      });
      setWorkspaces((current) =>
        current.map((view) =>
          view.id === workspaceId ? { ...view, metadata, encryptedMetadata } : view,
        ),
      );
    },
    [requireKey, workspaces],
  );

  const deleteWorkspace = useCallback(
    async (workspaceId: string) => {
      await fsJson(`/api/filespace/workspaces/${workspaceId}`, { method: "DELETE" });
      workspaceKeysRef.current.delete(workspaceId);
      await refreshWorkspaces();
    },
    [refreshWorkspaces],
  );

  const inviteUser = useCallback(
    async (workspaceId: string, user: UserDirectoryRow): Promise<InviteUserResult> => {
      const workspaceKey = requireKey(workspaceId);
      if (user.hasVault && user.publicKey) {
        const envelope = await wrapWorkspaceKeyForMember({
          workspaceKey,
          memberPublicKey: user.publicKey,
          workspaceId,
        });
        await fsJson(`/api/filespace/workspaces/${workspaceId}/members`, {
          json: { userId: user.id, wrappedWorkspaceKey: envelope },
        });
        await refreshWorkspaces();
        return { mode: "member", inviteCode: null, inviteId: null, inviteLink: null };
      }

      const code = generateInviteCode();
      const blob = await wrapWorkspaceKeyWithCode({
        workspaceKey,
        code,
        workspaceId,
      });
      const info = inviteKeyInfo(blob);
      const response = await fsJson<{ invite: { id: string } }>(
        `/api/filespace/workspaces/${workspaceId}/invites`,
        {
          json: {
            userId: user.id,
            encryptedWorkspaceKey: blob,
            kdfSalt: info.salt,
            kdfIterations: info.iterations,
          },
        },
      );
      return {
        mode: "code",
        inviteCode: code,
        inviteId: response.invite.id,
        inviteLink: inviteLinkFor(response.invite.id, code),
      };
    },
    [refreshWorkspaces, requireKey],
  );

  const acceptInvite = useCallback(
    async (invite: InviteDto, code: string) => {
      const vault = payload?.vault;
      if (!vault) throw new Error("Set up your vault before accepting an invite.");
      const workspaceKey = await unwrapWorkspaceKeyWithCode({
        blob: invite.encryptedWorkspaceKey,
        code,
        workspaceId: invite.workspaceId,
      });
      const envelope = await wrapWorkspaceKeyForMember({
        workspaceKey,
        memberPublicKey: vault.publicKey,
        workspaceId: invite.workspaceId,
      });
      await fsJson(`/api/filespace/invites/${invite.id}/accept`, {
        json: { wrappedWorkspaceKey: envelope },
      });
      workspaceKeysRef.current.set(invite.workspaceId, workspaceKey);
      await refreshWorkspaces();
      setActiveWorkspaceId(invite.workspaceId);
      return invite.workspaceId;
    },
    [payload, refreshWorkspaces],
  );

  const declineInvite = useCallback(async (inviteId: string) => {
    await fsJson(`/api/filespace/invites/${inviteId}`, { method: "DELETE" });
    setInvites((current) => current.filter((invite) => invite.id !== inviteId));
  }, []);

  const refreshInvites = useCallback(async () => {
    const response = await fsJson<{ invites: InviteDto[] }>("/api/filespace/invites");
    setInvites(response.invites);
    setPayload((current) =>
      current ? { ...current, pendingInvites: response.invites.length } : current,
    );
  }, []);

  const removeMember = useCallback(
    async (workspaceId: string, userId: string) => {
      const response = await fsJson<{ rekeyRecommended?: boolean }>(
        `/api/filespace/workspaces/${workspaceId}/members/${userId}`,
        { method: "DELETE" },
      );
      if (userId === payload?.user.id) {
        workspaceKeysRef.current.delete(workspaceId);
      }
      await refreshWorkspaces();
      return { rekeyRecommended: response.rekeyRecommended === true };
    },
    [payload, refreshWorkspaces],
  );

  const listEntries = useCallback(
    async (workspaceId: string, parentId?: string | null, trash = false) => {
      const key = requireKey(workspaceId);
      const params = new URLSearchParams();
      if (parentId) params.set("parentId", parentId);
      if (trash) params.set("trash", "1");
      const response = await fsJson<{
        entries: EntryDto[];
        ancestors: Array<{ id: string; encryptedMetadata: string }>;
        parentId: string | null;
      }>(
        `/api/filespace/workspaces/${workspaceId}/entries${
          params.toString() ? `?${params.toString()}` : ""
        }`,
      );

      const entries: EntryView[] = [];
      for (const entry of response.entries) {
        try {
          const meta = await decryptEntryMetadata(
            entry.encryptedMetadata,
            key,
            workspaceId,
          );
          entries.push({ ...entry, meta });
        } catch {
          entries.push({ ...entry, meta: fallbackMeta(entry.kind) });
        }
      }

      // Trash lists every deleted descendant; show only the top-most deleted
      // items so a trashed folder appears once and purging it cascades.
      const visibleEntries = trash
        ? (() => {
            const deletedIds = new Set(entries.map((entry) => entry.id));
            return entries.filter(
              (entry) => !entry.parentId || !deletedIds.has(entry.parentId),
            );
          })()
        : entries;

      const ancestors: Array<{ id: string; name: string }> = [];
      for (const ancestor of response.ancestors) {
        try {
          const meta = await decryptEntryMetadata(
            ancestor.encryptedMetadata,
            key,
            workspaceId,
          );
          ancestors.push({ id: ancestor.id, name: meta.name });
        } catch {
          ancestors.push({ id: ancestor.id, name: "Unreadable folder" });
        }
      }

      return { entries: visibleEntries, ancestors, parentId: response.parentId };
    },
    [requireKey],
  );

  const listAllEntries = useCallback(
    async (workspaceId: string) => {
      const key = requireKey(workspaceId);
      const response = await fsJson<{ entries: EntryDto[] }>(
        `/api/filespace/workspaces/${workspaceId}/entries?all=1`,
      );
      const entries: EntryView[] = [];
      for (const entry of response.entries) {
        try {
          const meta = await decryptEntryMetadata(entry.encryptedMetadata, key, workspaceId);
          entries.push({ ...entry, meta });
        } catch {
          entries.push({ ...entry, meta: fallbackMeta(entry.kind) });
        }
      }
      return entries;
    },
    [requireKey],
  );

  const createFolder = useCallback(
    async (workspaceId: string, parentId: string | null, name: string) => {
      const key = requireKey(workspaceId);
      const trimmed = name.trim();
      if (!trimmed) throw new Error("The folder name cannot be empty.");
      const metadata: EntryMetadata = { v: 1, kind: "folder", name: trimmed };
      const encryptedMetadata = await encryptEntryMetadata(metadata, key, workspaceId);
      const encryptedEvent = await encryptEventMessage(
        `Created folder ${trimmed}`,
        key,
        workspaceId,
      );
      const response = await fsJson<{ entry: EntryDto }>(
        `/api/filespace/workspaces/${workspaceId}/entries`,
        {
          json: {
            kind: "folder",
            parentId,
            encryptedMetadata,
            encryptedEvent,
          },
        },
      );
      return { ...response.entry, meta: metadata };
    },
    [requireKey],
  );

  const uploadFiles = useCallback(
    async (
      workspaceId: string,
      parentId: string | null,
      files: File[],
      handlers?: {
        onProgress?: (progress: UploadProgress) => void;
        signal?: AbortSignal;
      },
    ) => {
      const key = requireKey(workspaceId);
      const uploaded: EntryView[] = [];
      const failed: Array<{ name: string; error: string }> = [];

      for (const file of files) {
        const clientId =
          typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random()}`;
        const baseProgress = {
          entryId: clientId,
          name: file.name,
          total: file.size,
        };

        try {
          handlers?.signal?.throwIfAborted();
          const maxFileBytes = payload?.limits?.maxFileBytes;
          if (maxFileBytes && file.size > maxFileBytes) {
            throw new Error(
              `File is larger than the ${formatBytes(maxFileBytes)} server limit.`,
            );
          }
          handlers?.onProgress?.({
            ...baseProgress,
            phase: "encrypting",
            processed: 0,
          });

          const fileKey = generateFileKey();
          const encryptedBlob = await encryptFileToBlob(
            file,
            fileKey,
            (processed, total) => {
              handlers?.onProgress?.({
                ...baseProgress,
                phase: "encrypting",
                processed,
                total,
              });
            },
          );

          const metadata: EntryMetadata = {
            v: 1,
            kind: "file",
            name: file.name,
            mime: file.type || "application/octet-stream",
            size: file.size,
          };
          const encryptedMetadata = await encryptEntryMetadata(metadata, key, workspaceId);
          const encryptedFileKey = await wrapFileKey(fileKey, key, workspaceId);
          const encryptedEvent = await encryptEventMessage(
            `Uploaded ${file.name}`,
            key,
            workspaceId,
          );

          const created = await fsJson<{ entry: EntryDto }>(
            `/api/filespace/workspaces/${workspaceId}/entries`,
            {
              json: {
                kind: "file",
                parentId,
                encryptedMetadata,
                encryptedFileKey,
              },
            },
          );
          const entryId = created.entry.id;

          try {
            await fsUpload<{ ok: boolean }>({
              path: `/api/filespace/workspaces/${workspaceId}/entries/${entryId}/content`,
              body: encryptedBlob,
              signal: handlers?.signal,
              headers: {
                "x-filespace-key": encryptedFileKey,
                "x-filespace-event": encryptedEvent,
              },
              onProgress: (loaded, total) => {
                handlers?.onProgress?.({
                  ...baseProgress,
                  phase: "uploading",
                  processed: loaded,
                  total,
                });
              },
            });
          } catch (uploadError) {
            // Do not leave a half-created entry behind after a failed or
            // cancelled upload.
            await fsJson(
              `/api/filespace/workspaces/${workspaceId}/entries/${entryId}?permanent=1`,
              { method: "DELETE" },
            ).catch(() => undefined);
            throw uploadError;
          }

          handlers?.onProgress?.({
            ...baseProgress,
            phase: "done",
            processed: file.size,
          });
          uploaded.push({ ...created.entry, meta: metadata });
        } catch (uploadError) {
          if (handlers?.signal?.aborted) {
            throw uploadError;
          }
          const message =
            uploadError instanceof Error ? uploadError.message : "Upload failed.";
          handlers?.onProgress?.({
            ...baseProgress,
            phase: "error",
            processed: 0,
            error: message,
          });
          failed.push({ name: file.name, error: message });
        }
      }

      if (uploaded.length > 0) {
        await refreshWorkspaces();
      }
      return { uploaded, failed };
    },
    [payload, refreshWorkspaces, requireKey],
  );

  const addVersion = useCallback(
    async (
      workspaceId: string,
      entry: EntryView,
      file: File,
      onProgress?: (processed: number, total: number) => void,
    ) => {
      const key = requireKey(workspaceId);
      const fileKey = generateFileKey();
      const encryptedBlob = await encryptFileToBlob(file, fileKey, onProgress);
      const encryptedFileKey = await wrapFileKey(fileKey, key, workspaceId);
      const metadata: EntryMetadata = {
        ...entry.meta,
        v: 1,
        size: file.size,
        mime: file.type || entry.meta.mime,
      };
      const encryptedMetadata = await encryptEntryMetadata(metadata, key, workspaceId);
      const encryptedEvent = await encryptEventMessage(
        `Uploaded a new version of ${entry.meta.name}`,
        key,
        workspaceId,
      );

      await fsUpload<{ ok: boolean; version: number; size: number }>({
        path: `/api/filespace/workspaces/${workspaceId}/entries/${entry.id}/content`,
        body: encryptedBlob,
        headers: {
          "x-filespace-key": encryptedFileKey,
        },
        onProgress,
      });

      const patch = () =>
        fsJson(`/api/filespace/workspaces/${workspaceId}/entries/${entry.id}`, {
          method: "PATCH",
          json: { encryptedMetadata, encryptedEvent },
        });
      try {
        await patch();
      } catch {
        await patch();
      }

      await refreshWorkspaces();
      return {
        ...entry,
        meta: metadata,
        size: encryptedBlob.size,
        currentVersion: entry.currentVersion + 1,
      };
    },
    [refreshWorkspaces, requireKey],
  );

  const updateEntryMeta = useCallback(
    async (workspaceId: string, entry: EntryView, patch: Partial<EntryMetadata>) => {
      const key = requireKey(workspaceId);
      const metadata: EntryMetadata = { ...entry.meta, ...patch, v: 1 };
      const encryptedMetadata = await encryptEntryMetadata(metadata, key, workspaceId);
      const encryptedEvent = await encryptEventMessage(
        `Updated ${metadata.name}`,
        key,
        workspaceId,
      );
      const response = await fsJson<{ entry: EntryDto }>(
        `/api/filespace/workspaces/${workspaceId}/entries/${entry.id}`,
        { method: "PATCH", json: { encryptedMetadata, encryptedEvent } },
      );
      return { ...response.entry, meta: metadata };
    },
    [requireKey],
  );

  const moveEntry = useCallback(
    async (workspaceId: string, entry: EntryView, parentId: string | null) => {
      const key = requireKey(workspaceId);
      const encryptedEvent = await encryptEventMessage(
        `Moved ${entry.meta.name}`,
        key,
        workspaceId,
      );
      const response = await fsJson<{ entry: EntryDto }>(
        `/api/filespace/workspaces/${workspaceId}/entries/${entry.id}`,
        { method: "PATCH", json: { parentId, encryptedEvent } },
      );
      return { ...response.entry, meta: entry.meta };
    },
    [requireKey],
  );

  const trashEntry = useCallback(
    async (workspaceId: string, entry: EntryView) => {
      const key = requireKey(workspaceId);
      const encryptedEvent = await encryptEventMessage(
        `Moved ${entry.meta.name} to trash`,
        key,
        workspaceId,
      );
      await fsJson(`/api/filespace/workspaces/${workspaceId}/entries/${entry.id}`, {
        method: "DELETE",
        headers: { "x-filespace-event": encryptedEvent },
      });
    },
    [requireKey],
  );

  const restoreEntry = useCallback(
    async (workspaceId: string, entry: EntryView) => {
      await fsJson(
        `/api/filespace/workspaces/${workspaceId}/entries/${entry.id}/restore`,
        { method: "POST", json: {} },
      );
    },
    [],
  );

  const purgeEntry = useCallback(async (workspaceId: string, entry: EntryView) => {
    await fsJson(
      `/api/filespace/workspaces/${workspaceId}/entries/${entry.id}?permanent=1`,
      { method: "DELETE" },
    );
  }, []);

  const fetchVersions = useCallback(async (workspaceId: string, entryId: string) => {
    const response = await fsJson<{ versions: VersionDto[] }>(
      `/api/filespace/workspaces/${workspaceId}/entries/${entryId}/versions`,
    );
    return response.versions;
  }, []);

  const restoreVersion = useCallback(
    async (workspaceId: string, entryId: string, versionId: string) => {
      await fsJson(
        `/api/filespace/workspaces/${workspaceId}/entries/${entryId}/versions/${versionId}`,
        { method: "POST", json: {} },
      );
    },
    [],
  );

  const deleteVersion = useCallback(
    async (workspaceId: string, entryId: string, versionId: string) => {
      await fsJson(
        `/api/filespace/workspaces/${workspaceId}/entries/${entryId}/versions/${versionId}`,
        { method: "DELETE" },
      );
    },
    [],
  );

  const loadEntryBlob = useCallback(
    async (
      workspaceId: string,
      entry: EntryView,
      version?: VersionDto,
      onProgress?: (processed: number) => void,
    ) => {
      const key = requireKey(workspaceId);
      const wrappedKey = version?.encryptedFileKey ?? entry.encryptedFileKey;
      if (!wrappedKey) throw new Error("This file has no content.");
      const fileKey = await unwrapFileKey(wrappedKey, key, workspaceId);
      const query = version ? `?version=${version.version}` : "";
      const response = await fsDownloadStream(
        `/api/filespace/workspaces/${workspaceId}/entries/${entry.id}/content${query}`,
      );
      if (!response.body) throw new Error("The server returned an empty body.");
      // No expectedSize here: rolling back to an older version updates the
      // server-side ciphertext but cannot rewrite the encrypted metadata, so
      // the stored size is legitimately stale. Chunk framing + per-chunk GCM
      // tags + the trailing-data check already guarantee integrity.
      const blob = await decryptStreamToBlob(response.body, fileKey, { onProgress });
      return { blob, meta: entry.meta };
    },
    [requireKey],
  );

  const downloadEntry = useCallback(
    async (workspaceId: string, entry: EntryView, version?: VersionDto) => {
      const { blob, meta } = await loadEntryBlob(workspaceId, entry, version);
      const safe = safeFileName(meta.name);
      const extension = safe.match(/\.[^.]+$/)?.[0] ?? "";
      const base = extension ? safe.slice(0, -extension.length) : safe;
      const name = version ? `${base}.v${version.version}${extension}` : safe;
      saveBlob(blob, name);
    },
    [loadEntryBlob],
  );

  const downloadEntryClean = useCallback(
    async (workspaceId: string, entry: EntryView) => {
      const { blob, meta } = await loadEntryBlob(workspaceId, entry);
      const cleaned = await stripMetadata(blob, safeFileName(meta.name), meta.mime);
      saveBlob(cleaned.blob, cleaned.name);
    },
    [loadEntryBlob],
  );

  const downloadZip = useCallback(
    async (
      workspaceId: string,
      entries: EntryView[],
      zipName?: string,
      onProgress?: (message: string) => void,
    ) => {
      if (entries.length === 0) return 0;
      if (entries.length === 1 && entries[0].kind === "file") {
        await downloadEntry(workspaceId, entries[0]);
        return 1;
      }

      const { default: JSZip } = await import("jszip");
      const zip = new JSZip();
      let count = 0;

      const addEntry = async (entry: EntryView, prefix: string): Promise<void> => {
        const safe = safeFileName(entry.meta.name);
        if (entry.kind === "folder") {
          const folderPath = `${prefix}${safe}/`;
          zip.folder(folderPath);
          const listing = await listEntries(workspaceId, entry.id, false);
          for (const child of listing.entries) {
            await addEntry(child, folderPath);
          }
          return;
        }
        onProgress?.(`Decrypting ${safe}…`);
        const { blob } = await loadEntryBlob(workspaceId, entry);
        zip.file(`${prefix}${safe}`, blob);
        count += 1;
      };

      for (const entry of entries) {
        await addEntry(entry, "");
      }

      onProgress?.(`Packing ${count} file${count === 1 ? "" : "s"}…`);
      const blob = await zip.generateAsync({
        type: "blob",
        compression: "STORE",
      });
      saveBlob(blob, zipName ? `${safeFileName(zipName.replace(/\.zip$/i, ""))}.zip` : "filespace.zip");
      return count;
    },
    [downloadEntry, listEntries, loadEntryBlob],
  );

  const loadEvents = useCallback(
    async (workspaceId: string) => {
      const key = requireKey(workspaceId);
      const response = await fsJson<{ events: EventDto[] }>(
        `/api/filespace/workspaces/${workspaceId}/events`,
      );
      const decoded: LoadedEvents[] = [];
      for (const event of response.events) {
        const message = event.encryptedMessage
          ? await decryptEventMessage(event.encryptedMessage, key, workspaceId)
          : null;
        decoded.push({ ...event, message });
      }
      return decoded;
    },
    [requireKey],
  );

  useEffect(() => {
    void Promise.resolve().then(() => refreshVault());
  }, [refreshVault]);

  // Activity-based auto-lock. Only user gestures reset the timer so a
  // background poll cannot keep the vault unlocked forever.
  useEffect(() => {
    if (status !== "unlocked") return;
    const touch = () => setLastActivity(Date.now());
    const events: Array<keyof WindowEventMap> = [
      "pointerdown",
      "keydown",
      "wheel",
      "touchstart",
    ];
    for (const event of events) window.addEventListener(event, touch, { passive: true });
    return () => {
      for (const event of events) window.removeEventListener(event, touch);
    };
  }, [status]);

  useEffect(() => {
    if (status !== "unlocked") return;
    const timer = window.setInterval(() => {
      if (Date.now() - lastActivity >= AUTO_LOCK_MS) lock();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [lastActivity, lock, status]);

  const activeWorkspace = useMemo(
    () => workspaces.find((workspace) => workspace.id === activeWorkspaceId) ?? null,
    [activeWorkspaceId, workspaces],
  );

  const value = useMemo<FilespaceContextValue>(
    () => ({
      status,
      payload,
      workspaces,
      invites,
      activeWorkspace,
      activeWorkspaceId,
      error,
      autoLockMinutes: AUTO_LOCK_MS / 60_000,
      setActiveWorkspaceId,
      clearError,
      refresh: async () => {
        await refreshVault();
        await refreshWorkspaces();
      },
      createVault,
      unlock,
      lock,
      changePassphrase,
      createWorkspace,
      renameWorkspace,
      deleteWorkspace,
      inviteUser,
      acceptInvite,
      declineInvite,
      removeMember,
      listEntries,
      listAllEntries,
      createFolder,
      uploadFiles,
      addVersion,
      updateEntryMeta,
      moveEntry,
      trashEntry,
      restoreEntry,
      purgeEntry,
      fetchVersions,
      restoreVersion,
      deleteVersion,
      loadEntryBlob,
      downloadEntry,
      downloadEntryClean,
      downloadZip,
      loadEvents,
      refreshInvites,
    }),
    [
      acceptInvite,
      activeWorkspace,
      activeWorkspaceId,
      changePassphrase,
      clearError,
      createFolder,
      createVault,
      createWorkspace,
      declineInvite,
      deleteVersion,
      deleteWorkspace,
      downloadEntry,
      downloadEntryClean,
      downloadZip,
      error,
      fetchVersions,
      invites,
      inviteUser,
      listAllEntries,
      listEntries,
      loadEntryBlob,
      loadEvents,
      lock,
      moveEntry,
      payload,
      purgeEntry,
      refreshInvites,
      refreshVault,
      refreshWorkspaces,
      removeMember,
      renameWorkspace,
      restoreEntry,
      restoreVersion,
      status,
      trashEntry,
      unlock,
      updateEntryMeta,
      uploadFiles,
      addVersion,
      workspaces,
    ],
  );

  return <FilespaceContext.Provider value={value}>{children}</FilespaceContext.Provider>;
}

export function useFilespace(): FilespaceContextValue {
  const value = useContext(FilespaceContext);
  if (!value) {
    throw new Error("useFilespace must be used inside FilespaceProvider.");
  }
  return value;
}
