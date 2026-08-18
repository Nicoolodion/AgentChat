/**
 * Client-side helper for HTTP Basic Auth in front of the app (e.g. nginx
 * `auth_basic` access protection).
 *
 * When the deployment sits behind a reverse proxy that enforces basic auth,
 * the browser would normally pop its own credential dialog — which cannot be
 * styled and double-prompts alongside the app login. Instead the login page
 * offers "Proxy / Basic Auth" fields; the credentials are stored in
 * sessionStorage (never localStorage) and attached as an `Authorization:
 * Basic ...` header to every subsequent fetch so the proxy lets the request
 * through.
 *
 * When no basic auth is configured, the header is simply absent and nothing
 * changes.
 */

const STORAGE_KEY = "chatinterface_basic_auth";

type BasicAuthCredentials = {
  username: string;
  password: string;
};

function safeStorage(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) return null;
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function getBasicAuthCredentials(): BasicAuthCredentials | null {
  const storage = safeStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as BasicAuthCredentials;
    if (typeof parsed?.username === "string" && typeof parsed?.password === "string") {
      return parsed;
    }
  } catch {
    /* corrupt entry — ignore */
  }
  return null;
}

export function setBasicAuthCredentials(username: string, password: string): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    if (username || password) {
      storage.setItem(STORAGE_KEY, JSON.stringify({ username, password }));
    } else {
      storage.removeItem(STORAGE_KEY);
    }
  } catch {
    /* storage full/unavailable — ignore */
  }
}

export function clearBasicAuthCredentials(): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

/** The `Authorization: Basic ...` header value, or undefined when not set. */
export function getBasicAuthHeader(): string | undefined {
  const creds = getBasicAuthCredentials();
  if (!creds) return undefined;
  const encoded = btoa(`${creds.username}:${creds.password}`);
  return `Basic ${encoded}`;
}

/** Merge the basic-auth header into an existing RequestInit (if configured). */
export function attachBasicAuth(init: RequestInit = {}): RequestInit {
  const header = getBasicAuthHeader();
  if (!header) return init;
  return {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      Authorization: header,
    },
  };
}
