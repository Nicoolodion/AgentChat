/**
 * Matrix integration — minimal Client-Server API HTTP client.
 *
 * No SDK dependency: Conduit's CS API is plain REST over JSON. This implements
 * exactly the surface the bot/scheduler/tool need: access-token auth, /sync,
 * send/join/createRoom, room messages backfill, login-by-password, and login
 * token caching (spec §6.2). E2EE/Olm is out of scope for the transport layer
 * (see conduit.toml + deploy notes): the homeserver is a private, single-
 * operator instance; rooms may be unencrypted. allow_encryption is enabled so
 * the operator can turn on E2EE per room later — adding matrix-nio-style Olm
 * support would then be a focused follow-up, not a rewrite.
 */
import { randomBytes } from "node:crypto";

import { env } from "@/lib/env";
import { readJsonFile, writeJsonFileAtomic, matrixDir } from "./store";

const LOCK_RETRY_MS = 2000;

/**
 * Hard ceiling for any single homeserver request. Without it a hung Conduit
 * freezes the sync loop with no backoff. Override with
 * MATRIX_HTTP_TIMEOUT_MS (milliseconds); the rejection propagates to the
 * caller's catch/backoff, which is unchanged.
 */
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;

function httpTimeoutSignal(): AbortSignal {
  const raw = Number(process.env.MATRIX_HTTP_TIMEOUT_MS);
  const ms = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_HTTP_TIMEOUT_MS;
  return AbortSignal.timeout(ms);
}

type SyncState = { since?: string; token?: string };

function base(): string {
  const url = env.MATRIX_HOMESERVER_URL;
  if (!url) throw new Error("MATRIX_HOMESERVER_URL is not configured");
  return url.replace(/\/+$/, "");
}

function serverName(): string {
  if (env.MATRIX_SERVER_NAME) return env.MATRIX_SERVER_NAME;
  const u = new URL(base());
  return u.hostname;
}

export function fullUserId(localpart: string): string {
  return `@${localpart.replace(/^@/, "")}:${serverName()}`;
}

export function isConfigured(): boolean {
  return Boolean(env.MATRIX_HOMESERVER_URL);
}

/** Whether the operator trusts a sender (spec §6.3: only owner messages count). */
export function isOwner(sender: string): boolean {
  const owner = env.MATRIX_OWNER_USER_ID;
  if (!owner) return false;
  // User IDs are `@localpart:server`. The localpart is case-sensitive (a
  // case-insensitive compare would trust a different account), while the
  // server-name part is case-insensitive per the Matrix spec.
  const split = (id: string): { local: string; server: string } | null => {
    const m = /^(@[^:]+):(.+)$/.exec(id);
    return m ? { local: m[1], server: m[2].toLowerCase() } : null;
  };
  const a = split(sender);
  const b = split(owner);
  if (!a || !b) return sender === owner;
  return a.local === b.local && a.server === b.server;
}

/** Cache + load the bot's access token so it survives restarts. */
type TokenCache = { accessToken: string; userId: string; cachedAt: string };

function tokenCachePath(): string {
  return matrixDir("token.json");
}

export async function getCachedToken(): Promise<TokenCache | null> {
  const cached = await readJsonFile<TokenCache | null>(tokenCachePath(), null);
  return cached && cached.accessToken ? cached : null;
}

export async function cacheToken(value: TokenCache): Promise<void> {
  await writeJsonFileAtomic(tokenCachePath(), value);
}

/** Resolve the bot's access token: env token > cached token > login w/ password. */
async function resolveToken(): Promise<string> {
  if (env.MATRIX_BOT_ACCESS_TOKEN) return env.MATRIX_BOT_ACCESS_TOKEN;
  const cached = await getCachedToken();
  if (cached) return cached.accessToken;
  if (!env.MATRIX_BOT_USERNAME || !env.MATRIX_BOT_PASSWORD) {
    throw new Error("Matrix bot has no access token and no username/password to log in with");
  }
  const txId = `login-${randomBytes(6).toString("hex")}`;
  const res = await httpJson<LoginResponse>("POST", `/_matrix/client/v3/login/${txId}`, undefined, {
    type: "m.login.password",
    identifier: { type: "m.id.user", user: env.MATRIX_BOT_USERNAME },
    password: env.MATRIX_BOT_PASSWORD,
  });
  if (!res?.access_token) throw new Error(`Matrix login failed: ${JSON.stringify(res)}`);
  const token: TokenCache = {
    accessToken: res.access_token,
    userId: res.user_id ?? env.MATRIX_BOT_USER_ID ?? fullUserId(env.MATRIX_BOT_USERNAME),
    cachedAt: new Date().toISOString(),
  };
  await cacheToken(token);
  return token.accessToken;
}

/** Drop the cached token (forces a fresh login). Used by token rotation. */
export async function invalidateToken(): Promise<void> {
  await writeJsonFileAtomic(tokenCachePath(), null as unknown as TokenCache);
}

/** The bot's own Matrix user id (env > cached-token > derived localpart). */
export async function botUserId(): Promise<string> {
  if (env.MATRIX_BOT_USER_ID) return env.MATRIX_BOT_USER_ID;
  const cached = await getCachedToken();
  if (cached?.userId) return cached.userId;
  if (env.MATRIX_BOT_USERNAME) return fullUserId(env.MATRIX_BOT_USERNAME);
  throw new Error("Cannot determine bot user id (set MATRIX_BOT_USER_ID)");
}

let activeSync: SyncState = {};

// ── Persisted /sync state + event dedupe ─────────────────────────────────
// Without persisting `next_batch`, every process restart (deploys happen often)
// re-fetches the recent timeline and re-dispatches the owner's last messages —
// duplicate agent runs and replies. Persist the token (and a bounded set of
// recently handled event ids, which also covers resetSync/reconnect) so a
// restart resumes where it left off.
const SYNC_STATE_FILE = "sync.json";
const SEEN_EVENT_LIMIT = 500;
const seenEventIds = new Set<string>();
let syncHydrated = false;

async function hydrateSyncState(): Promise<void> {
  if (syncHydrated) return;
  syncHydrated = true;
  try {
    const stored = await readJsonFile<{ since?: string; seen?: string[] }>(
      matrixDir(SYNC_STATE_FILE),
      {},
    );
    if (stored.since) activeSync.since = stored.since;
    for (const id of stored.seen ?? []) seenEventIds.add(id);
  } catch {
    // Corrupt/missing state: start fresh.
  }
}

async function persistSyncState(): Promise<void> {
  await writeJsonFileAtomic(matrixDir(SYNC_STATE_FILE), {
    since: activeSync.since,
    seen: Array.from(seenEventIds).slice(-SEEN_EVENT_LIMIT),
  }).catch(() => undefined);
}

function rememberEvent(eventId: string): boolean {
  if (!eventId) return true;
  if (seenEventIds.has(eventId)) return false;
  seenEventIds.add(eventId);
  while (seenEventIds.size > SEEN_EVENT_LIMIT * 2) {
    const oldest = seenEventIds.values().next().value;
    if (oldest === undefined) break;
    seenEventIds.delete(oldest);
  }
  return true;
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

/** Low-level CS API call with auth + standard Matrix error handling. */
async function httpJson<T>(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  query?: Record<string, string | number | boolean | undefined>,
): Promise<T> {
  let url = `${base()}${path}`;
  if (query) {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) sp.set(k, String(v));
    }
    url += `?${sp.toString()}`;
  }
  const init: RequestInit = { method, headers: {}, signal: httpTimeoutSignal() };
  if (token) init.headers = { ...init.headers, ...authHeaders(token) };
  if (body !== undefined) init.body = JSON.stringify(body);

  const res = await fetch(url, init);
  const text = await res.text();
  const data = text ? (safeParse(text) as MatrixErrorBody | null) : null;
  if (!res.ok) {
    const code = data?.errcode ?? "M_UNKNOWN";
    const msg = data?.error ?? res.statusText;
    const err = new Error(`Matrix ${method} ${path} -> ${res.status} ${code}: ${msg}`) as Error & {
      status?: number;
      errcode?: string;
    };
    err.status = res.status;
    err.errcode = code;
    throw err;
  }
  return (data ?? {}) as T;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

type LoginResponse = { access_token?: string; user_id?: string };
type MatrixErrorBody = { errcode?: string; error?: string };

type MatrixEvent = {
  type?: string;
  sender?: string;
  event_id?: string;
  origin_server_ts?: number;
  content?: Record<string, unknown>;
};

type SyncRoom = {
  timeline?: { events?: MatrixEvent[] };
  state?: { events?: MatrixEvent[] };
};

type SyncPayload = {
  next_batch?: string;
  rooms?: { join?: Record<string, SyncRoom>; invite?: Record<string, unknown> };
};

type HistoryPayload = { start?: string; end?: string; chunk?: MatrixEvent[] };

/** Send a text message (m.room.message, msgtype m.text). Returns the event id. */
export async function sendText(
  roomId: string,
  text: string,
  opts: { html?: string; replyTo?: string } = {},
): Promise<string> {
  const token = await resolveToken();
  const txId = `$${randomBytes(8).toString("hex")}-${Date.now()}`;
  const content: Record<string, unknown> = opts.html
    ? {
        msgtype: "m.text",
        body: text,
        format: "org.matrix.msc1767.message",
        formatted_body: opts.html,
        "m.markup": [{ type: "text", body: text }],
      }
    : { msgtype: "m.text", body: text };
  if (opts.replyTo) {
    content["m.relates_to"] = { "m.in_reply_to": { event_id: opts.replyTo } };
  }
  const res = await httpJson<{ event_id: string }>(
    "PUT",
    `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txId}`,
    token,
    content,
  );
  return res.event_id;
}

/** Upload media to the Matrix media store, returning the mxc:// URI. */
export async function uploadMedia(
  data: Buffer | Uint8Array,
  mimeType: string,
  filename?: string,
): Promise<string> {
  const token = await resolveToken();
  const url = `${base()}/_matrix/media/v3/upload`;
  const sp = new URLSearchParams();
  if (filename) sp.set("filename", filename);
  const res = await fetch(`${url}?${sp.toString()}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": mimeType,
    },
    body: (data instanceof Uint8Array ? data : new Uint8Array(data)) as BodyInit,
    signal: httpTimeoutSignal(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Matrix media upload failed (${res.status}): ${text}`);
  }
  const json = (await res.json()) as { content_uri?: string };
  if (!json.content_uri) throw new Error("Media upload returned no content_uri");
  return json.content_uri;
}

type MediaInfo = {
  mimetype?: string;
  size?: number;
  w?: number;
  h?: number;
  duration?: number;
};

/** Send a media event (m.image / m.video / m.file / m.audio) to a room. */
export async function sendMedia(
  roomId: string,
  msgtype: "m.image" | "m.video" | "m.file" | "m.audio",
  mxcUri: string,
  body: string,
  info?: MediaInfo,
): Promise<string> {
  const token = await resolveToken();
  const txId = `$${randomBytes(8).toString("hex")}-${Date.now()}`;
  const content: Record<string, unknown> = {
    msgtype,
    body,
    url: mxcUri,
  };
  if (info) content.info = info;
  const res = await httpJson<{ event_id: string }>(
    "PUT",
    `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txId}`,
    token,
    content,
  );
  return res.event_id;
}

/** Convenience: upload a buffer + send it as media in one call. */
export async function sendMediaFile(
  roomId: string,
  data: Buffer,
  mimeType: string,
  filename: string,
  opts: { width?: number; height?: number; duration?: number } = {},
): Promise<string> {
  const mxc = await uploadMedia(data, mimeType, filename);
  const msgtype =
    mimeType.startsWith("image/") ? "m.image"
    : mimeType.startsWith("video/") ? "m.video"
    : mimeType.startsWith("audio/") ? "m.audio"
    : "m.file";
  const info: MediaInfo = { mimetype: mimeType, size: data.length };
  if (opts.width) info.w = opts.width;
  if (opts.height) info.h = opts.height;
  if (opts.duration) info.duration = opts.duration;
  return sendMedia(roomId, msgtype, mxc, filename, info);
}

/** Send a notice (used for system/oversight replies so they read as the bot). */
export function sendNotice(roomId: string, text: string): Promise<string> {
  return sendTextRaw(roomId, text, "m.notice");
}

async function sendTextRaw(roomId: string, text: string, msgtype: string): Promise<string> {
  const token = await resolveToken();
  const txId = `$${randomBytes(8).toString("hex")}-${Date.now()}`;
  const res = await httpJson<{ event_id: string }>(
    "PUT",
    `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txId}`,
    token,
    { msgtype, body: text },
  );
  return res.event_id;
}

/** Send a typing / presence-style marker (spec §14: "Thinking" indicator). */
export async function sendTyping(roomId: string, typing: boolean, timeoutMs = 8000): Promise<void> {
  try {
    const token = await resolveToken();
    await httpJson(
      "PUT",
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(
        await botUserId(),
      )}`,
      token,
      { typing, timeout: timeoutMs },
    );
  } catch {
    // Typing indicators are best-effort; never fail the message on them.
  }
}

/** Join a room (by id or alias). */
export async function joinRoom(roomIdOrAlias: string): Promise<string> {
  const token = await resolveToken();
  const res = await httpJson<{ room_id: string }>(
    "POST",
    `/_matrix/client/v3/join/${encodeURIComponent(roomIdOrAlias.startsWith("!") ? roomIdOrAlias : roomIdOrAlias)}`,
    token,
    {},
  );
  return res.room_id;
}

/** Invite a user to a room. */
export async function inviteUser(roomId: string, userId: string): Promise<void> {
  const token = await resolveToken();
  await httpJson(
    "POST",
    `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite`,
    token,
    { user_id: userId },
  );
}

/** Create a room (spec §5 rooms). inviteIds may be empty. */
export async function createRoom(input: {
  name: string;
  topic?: string;
  preset?: "private_chat" | "trusted_private_chat" | "public_chat";
  invite?: string[];
}): Promise<string> {
  const token = await resolveToken();
  const res = await httpJson<{ room_id: string }>(
    "POST",
    "/_matrix/client/v3/createRoom",
    token,
    {
      name: input.name,
      topic: input.topic,
      preset: input.preset ?? "trusted_private_chat",
      invite: input.invite ?? [],
    },
  );
  return res.room_id;
}

/** Resolve a room's friendly name (m.room.name state), best-effort. */
export async function getRoomName(roomId: string): Promise<string> {
  try {
    const token = await resolveToken();
    const res = await httpJson<{ name?: string }>(
      "GET",
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.name`,
      token,
    );
    return res.name ?? roomId;
  } catch {
    return roomId;
  }
}

export type RoomSummary = {
  roomId: string;
  name: string;
  members: string[];
};

/** List joined rooms + their member ids. */
export async function listRooms(): Promise<RoomSummary[]> {
  const token = await resolveToken();
  const joined = await httpJson<{ joined_rooms?: string[] }>(
    "GET",
    "/_matrix/client/v3/joined_rooms",
    token,
  );
  const rooms: RoomSummary[] = [];
  for (const roomId of joined.joined_rooms ?? []) {
    const name = await getRoomName(roomId).catch(() => roomId);
    const members = await getRoomMembers(roomId, token).catch(() => [] as string[]);
    rooms.push({ roomId, name, members });
  }
  return rooms;
}

async function getRoomMembers(roomId: string, token: string): Promise<string[]> {
  const res = await httpJson<{ joined?: Record<string, unknown> }>(
    "GET",
    `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/members`,
    token,
    undefined,
    { membership: "join" },
  );
  return Object.keys(res.joined ?? {});
}

/** Backfill recent message events for context (spec §11 get_room_history). */
export type HistoryEvent = {
  eventId: string;
  sender: string;
  body: string;
  ts: number;
  msgtype?: string;
  mxcUrl?: string;
  info?: { mimetype?: string; size?: number; w?: number; h?: number };
};

export async function getRoomHistory(roomId: string, limit = 20): Promise<HistoryEvent[]> {
  const token = await resolveToken();
  const res = await httpJson<HistoryPayload>(
    "GET",
    `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages`,
    token,
    undefined,
    { dir: "b", limit },
  );
  const events: HistoryEvent[] = [];
  for (const ev of res.chunk ?? []) {
    if (ev.type !== "m.room.message") continue;
    const content = ev.content ?? {};
    const body = content.body;
    if (typeof body !== "string") continue;
    const msgtype = typeof content.msgtype === "string" ? content.msgtype : undefined;
    const mxcUrl = typeof content.url === "string" ? content.url : undefined;
    const info = content.info as { mimetype?: string; size?: number; w?: number; h?: number } | undefined;
    events.push({
      eventId: ev.event_id ?? "",
      sender: ev.sender ?? "",
      body,
      ts: ev.origin_server_ts ?? 0,
      msgtype,
      mxcUrl,
      info,
    });
  }
  return events;
}

export type SyncResult = {
  /** Joined-room timeline events not yet seen (since the last sync). */
  rooms: Array<{ roomId: string; name?: string; events: InboundEvent[] }>;
  /** Room invites for the bot. */
  invites: string[];
};

type InboundEvent = {
  eventId: string;
  sender: string;
  body: string;
  ts: number;
  msgtype?: string;
  mxcUrl?: string;
  info?: { mimetype?: string; size?: number; w?: number; h?: number };
};

/** Perform one incremental /sync poll. Returns only m.room.message text events. */
export async function syncOnce(timeoutMs = 9000): Promise<SyncResult> {
  await hydrateSyncState();
  const token = await resolveToken();
  const query: Record<string, string | number | boolean | undefined> = {
    timeout: timeoutMs,
    full_state: false,
  };
  if (activeSync.since) query.since = activeSync.since;
  const res = await httpJson<SyncPayload>(
    "GET",
    "/_matrix/client/v3/sync",
    token,
    undefined,
    query,
  );
  if (res.next_batch) activeSync.since = res.next_batch;

  const rooms: SyncResult["rooms"] = [];
  for (const [roomId, roomData] of Object.entries(res.rooms?.join ?? {})) {
    const events: InboundEvent[] = [];
    for (const ev of roomData.timeline?.events ?? []) {
      if (ev.type !== "m.room.message") continue;
      const content = ev.content ?? {};
      const body = content.body;
      if (typeof body !== "string") continue;
      // For media events (m.image etc), body is often the filename and may be
      // empty for some clients — accept it as long as there's a url.
      const msgtype = typeof content.msgtype === "string" ? content.msgtype : undefined;
      const mxcUrl = typeof content.url === "string" ? content.url : undefined;
      const info = content.info as { mimetype?: string; size?: number; w?: number; h?: number } | undefined;
      if (!body.trim() && !mxcUrl) continue;
      if (!rememberEvent(ev.event_id ?? "")) continue;
      events.push({
        eventId: ev.event_id ?? "",
        sender: ev.sender ?? "",
        body,
        ts: ev.origin_server_ts ?? Date.now(),
        msgtype,
        mxcUrl,
        info,
      });
    }
    const nameEvent = roomData.state?.events?.find((s) => s.type === "m.room.name");
    const name =
      typeof nameEvent?.content?.name === "string" ? nameEvent.content.name : undefined;
    rooms.push({ roomId, name, events });
  }
  const invites = Object.keys(res.rooms?.invite ?? {});
  await persistSyncState();
  return { rooms, invites };
}

/** Reset sync state so the next sync is full-state (used on reconnect). */
export function resetSync(): void {
  activeSync = {};
}

/** Download media from a mxc:// URI. Returns the binary + content-type. */
export async function downloadMedia(mxcUri: string): Promise<{ data: Buffer; contentType: string }> {
  // mxc://server/mediaId
  const match = mxcUri.match(/^mxc:\/\/([^/]+)\/(.+)$/);
  if (!match) throw new Error(`Invalid mxc URI: ${mxcUri}`);
  const [, server, mediaId] = match;
  const token = await resolveToken();
  const url = `${base()}/_matrix/client/v1/media/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "follow",
    signal: httpTimeoutSignal(),
  });
  if (!res.ok) {
    throw new Error(`Media download failed (${res.status}) for ${mxcUri}`);
  }
  const data = Buffer.from(await res.arrayBuffer());
  const contentType = res.headers.get("content-type") ?? "application/octet-stream";
  return { data, contentType };
}

/** Convert an mxc:// URI to an HTTP URL (for client-side preview). */
export function mxcToHttp(mxcUri: string): string {
  const match = mxcUri.match(/^mxc:\/\/([^/]+)\/(.+)$/);
  if (!match) return mxcUri;
  const [, server, mediaId] = match;
  return `${base()}/_matrix/client/v1/media/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`;
}

export { LOCK_RETRY_MS };
