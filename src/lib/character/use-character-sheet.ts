"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type {
  CharacterHealth,
  CharacterSection,
} from "@/lib/character/card";

/**
 * One JSON character card in the session workspace. Mirrors the server-side
 * `CharacterFileMeta` (lib/character/store.ts) without importing that
 * server-only module into the client bundle.
 */
export type CharacterFileMeta = {
  path: string;
  name: string;
  size: number;
  modifiedAt: string;
  valid: boolean;
  spec?: string;
  characterName?: string;
  error?: string;
};

/** @deprecated Kept for existing imports; use `CharacterFileMeta`. */
export type CharacterFile = CharacterFileMeta;

export type CharacterSheet = {
  name: string;
  sections: CharacterSection[];
};

type LoadResponse = {
  error?: string;
  files?: CharacterFileMeta[];
  invalidFiles?: CharacterFileMeta[];
  selected?: {
    path: string;
    card: CharacterSheet;
    health?: CharacterHealth;
    modifiedAt?: string;
  } | null;
};

type Snapshot = {
  selectedPath: string | null;
  selectedModifiedAt: string | null;
  filesKey: string;
};

const PATH_STORAGE_PREFIX = "chatinterface:character-path:";

function storageKey(sessionId: string): string {
  return `${PATH_STORAGE_PREFIX}${sessionId}`;
}

function readStoredPath(sessionId: string | null): string | null {
  if (!sessionId || typeof window === "undefined") return null;
  try {
    const value = window.localStorage.getItem(storageKey(sessionId));
    return value && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function writeStoredPath(sessionId: string | null, filePath: string | null): void {
  if (!sessionId || typeof window === "undefined") return;
  try {
    if (filePath) window.localStorage.setItem(storageKey(sessionId), filePath);
    else window.localStorage.removeItem(storageKey(sessionId));
  } catch {
    // Storage can be unavailable (private mode/quota); selection still works.
  }
}

function filesKey(
  files: CharacterFileMeta[],
  invalidFiles: CharacterFileMeta[]
): string {
  return [...files, ...invalidFiles]
    .map((file) => `${file.path}@${file.modifiedAt}`)
    .join("|");
}

function findMeta(
  files: CharacterFileMeta[],
  invalidFiles: CharacterFileMeta[],
  filePath: string
): CharacterFileMeta | undefined {
  return (
    files.find((file) => file.path === filePath) ??
    invalidFiles.find((file) => file.path === filePath)
  );
}

/** First parseable card, falling back to the first entry (legacy responses). */
function firstCardPath(files: CharacterFileMeta[]): string | null {
  return (
    files.find((file) => file.valid !== false)?.path ??
    files[0]?.path ??
    null
  );
}

/**
 * Single source of truth for the Character section panel and the editor
 * overlay. Both used to keep their own copy (the panel fetched, the overlay
 * snapshotted), which made a save-then-reopen race possible: the overlay could
 * reopen before the panel's second GET landed and show the pre-save values.
 *
 * Loading is request-sequenced and abortable so overlapping refreshes (the
 * agent emits several `done`/`tool_done` events per run) cannot let an older
 * response overwrite a newer one.
 *
 * The selected card path is remembered per session in localStorage, and a
 * visibility-aware poll picks up changes made to the card on disk (e.g. the
 * agent writing the file through a shell/ipython tool).
 */
export function useCharacterSheet(
  sessionId: string | null,
  refreshKey: number,
  options?: { pollMs?: number }
) {
  const pollMs = options?.pollMs ?? 10_000;

  const [files, setFiles] = useState<CharacterFileMeta[]>([]);
  const [invalidFiles, setInvalidFiles] = useState<CharacterFileMeta[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [card, setCard] = useState<CharacterSheet | null>(null);
  const [health, setHealth] = useState<CharacterHealth | null>(null);
  const [loading, setLoading] = useState(Boolean(sessionId));
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedRef = useRef<string | null>(null);
  const cardRef = useRef<CharacterSheet | null>(null);
  const loadedSessionRef = useRef<string | null>(null);
  const requestRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const snapshotRef = useRef<Snapshot | null>(null);

  useEffect(() => {
    selectedRef.current = selectedPath;
  }, [selectedPath]);

  useEffect(() => {
    cardRef.current = card;
  }, [card]);

  const load = useCallback(
    async (preferred?: string | null, loadOptions?: { silent?: boolean }) => {
      const silent = loadOptions?.silent ?? false;
      // Invalidate/abort anything already on the wire first, so a session
      // change to null cannot be overwritten by the old chat's late response.
      const requestId = ++requestRef.current;
      abortRef.current?.abort();

      // Character sheets are session-scoped. On a session change, drop the old
      // card before fetching so the previous chat's sheet is never shown, and
      // restore the card the user last selected in this session.
      if (loadedSessionRef.current !== sessionId) {
        loadedSessionRef.current = sessionId;
        selectedRef.current = null;
        cardRef.current = null;
        preferred = readStoredPath(sessionId);
        setFiles([]);
        setInvalidFiles([]);
        setSelectedPath(null);
        setCard(null);
        setHealth(null);
        snapshotRef.current = null;
      }

      if (!sessionId) {
        setLoading(false);
        setError(null);
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;

      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const listRes = await fetch(`/api/agent/sessions/${sessionId}/character`, {
          signal: controller.signal,
        });
        const listData = (await listRes.json().catch(() => ({}))) as LoadResponse;
        if (requestId !== requestRef.current) return;

        const fileList = Array.isArray(listData.files) ? listData.files : [];
        const invalidList = Array.isArray(listData.invalidFiles)
          ? listData.invalidFiles
          : [];
        setFiles(fileList);
        setInvalidFiles(invalidList);

        const target =
          preferred && findMeta(fileList, invalidList, preferred)
            ? preferred
            : firstCardPath(fileList);

        if (!target) {
          selectedRef.current = null;
          setSelectedPath(null);
          setCard(null);
          setHealth(null);
          snapshotRef.current = {
            selectedPath: null,
            selectedModifiedAt: null,
            filesKey: filesKey(fileList, invalidList),
          };
          return;
        }

        const res = await fetch(
          `/api/agent/sessions/${sessionId}/character?path=${encodeURIComponent(target)}`,
          { signal: controller.signal },
        );
        const data = (await res.json().catch(() => ({}))) as LoadResponse;
        if (requestId !== requestRef.current) return;

        selectedRef.current = target;
        setSelectedPath(target);
        writeStoredPath(sessionId, target);

        if (!res.ok || !data.selected) {
          if (!silent) {
            setError(data.error ?? "Failed to load character sheet.");
            cardRef.current = null;
            setCard(null);
            setHealth(null);
          }
          return;
        }

        cardRef.current = data.selected.card;
        setCard(data.selected.card);
        setHealth(data.selected.health ?? null);
        snapshotRef.current = {
          selectedPath: target,
          selectedModifiedAt:
            data.selected.modifiedAt ??
            findMeta(fileList, invalidList, target)?.modifiedAt ??
            null,
          filesKey: filesKey(fileList, invalidList),
        };
      } catch {
        if (controller.signal.aborted || requestId !== requestRef.current) return;
        if (!silent) setError("Failed to load character sheets.");
      } finally {
        if (requestId === requestRef.current) setLoading(false);
      }
    },
    [sessionId],
  );

  useEffect(() => {
    // Background refreshes keep the current card on screen and never flash the
    // panel's spinner; the manual refresh button still shows it via `reload`.
    // A session switch is never silent, though: there is no card for the new
    // session yet, so its first load should show the spinner.
    const sameSession = loadedSessionRef.current === sessionId;
    void load(selectedRef.current, {
      silent: sameSession && Boolean(cardRef.current),
    });
  }, [load, refreshKey, sessionId]);

  const selectFile = useCallback(
    (filePath: string) => {
      writeStoredPath(sessionId, filePath);
      void load(filePath);
    },
    [load, sessionId],
  );

  const reload = useCallback(() => {
    void load(selectedRef.current);
  }, [load]);

  const createSheet = useCallback(
    async (name: string): Promise<boolean> => {
      if (!sessionId) return false;
      setCreating(true);
      setError(null);
      try {
        const res = await fetch(`/api/agent/sessions/${sessionId}/character`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Requested-With": "ChatInterface",
          },
          body: JSON.stringify({ name }),
        });
        const data = (await res.json().catch(() => ({}))) as LoadResponse & {
          selected?: { path: string; card?: CharacterSheet } | null;
        };
        if (!res.ok) throw new Error(data.error ?? "Failed to create character sheet.");
        if (data.selected?.path) writeStoredPath(sessionId, data.selected.path);
        await load(data.selected?.path ?? null);
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to create character sheet.");
        return false;
      } finally {
        setCreating(false);
      }
    },
    [sessionId, load],
  );

  /**
   * Apply the card returned by a PUT immediately, without waiting for a
   * refresh GET. Invalidates any in-flight load (and poll) so a stale response
   * that was already on the wire cannot undo the save.
   */
  const applySavedCard = useCallback(
    (filePath: string, nextCard: CharacterSheet, nextHealth?: CharacterHealth) => {
      requestRef.current += 1;
      abortRef.current?.abort();
      pollAbortRef.current?.abort();
      pollAbortRef.current = null;
      selectedRef.current = filePath;
      cardRef.current = nextCard;
      setSelectedPath(filePath);
      setCard(nextCard);
      if (nextHealth !== undefined) setHealth(nextHealth);
      setLoading(false);
      setError(null);
      writeStoredPath(sessionId, filePath);
    },
    [sessionId],
  );

  /**
   * One polling pass: compare the list endpoint against the last known
   * snapshot and silently re-read the selected card (or fall back to the
   * first file) only when something on disk actually changed.
   */
  const poll = useCallback(async () => {
    if (!sessionId) return;
    if (
      typeof document !== "undefined" &&
      document.visibilityState !== "visible"
    ) {
      return;
    }

    const requestAtStart = requestRef.current;
    pollAbortRef.current?.abort();
    const controller = new AbortController();
    pollAbortRef.current = controller;

    try {
      const res = await fetch(`/api/agent/sessions/${sessionId}/character`, {
        signal: controller.signal,
      });
      const data = (await res.json().catch(() => ({}))) as LoadResponse;
      if (controller.signal.aborted) return;
      // A load/save started while this poll was in flight: its result is newer
      // than anything the poll would do, so back off entirely.
      if (requestRef.current !== requestAtStart) return;

      const fileList = Array.isArray(data.files) ? data.files : [];
      const invalidList = Array.isArray(data.invalidFiles)
        ? data.invalidFiles
        : [];
      setFiles(fileList);
      setInvalidFiles(invalidList);

      const selected = selectedRef.current;
      const previous = snapshotRef.current;
      const selectedMeta = selected
        ? findMeta(fileList, invalidList, selected)
        : undefined;
      const nextFilesKey = filesKey(fileList, invalidList);
      const changed =
        !previous ||
        previous.filesKey !== nextFilesKey ||
        previous.selectedPath !== selected ||
        (selected !== null && !selectedMeta) ||
        (selectedMeta?.modifiedAt ?? null) !== previous.selectedModifiedAt;

      if (!changed) return;

      const target =
        selected && selectedMeta
          ? selected
          : firstCardPath(fileList) ?? invalidList[0]?.path ?? null;

      if (!target) {
        selectedRef.current = null;
        cardRef.current = null;
        setSelectedPath(null);
        setCard(null);
        setHealth(null);
        snapshotRef.current = {
          selectedPath: null,
          selectedModifiedAt: null,
          filesKey: nextFilesKey,
        };
        return;
      }

      await load(target, { silent: true });
    } catch {
      // Transient polling failures are silent; the next tick retries.
    }
  }, [sessionId, load]);

  useEffect(() => {
    if (!sessionId) return;

    const timer = window.setInterval(() => {
      void poll();
    }, Math.max(1_000, pollMs));

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void poll();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      pollAbortRef.current?.abort();
      pollAbortRef.current = null;
    };
  }, [sessionId, pollMs, poll]);

  return {
    sessionId,
    files,
    invalidFiles,
    selectedPath,
    card,
    health,
    loading,
    creating,
    error,
    reload,
    selectFile,
    createSheet,
    applySavedCard,
  };
}

export type CharacterSheetState = ReturnType<typeof useCharacterSheet>;
