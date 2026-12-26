/**
 * Provider registry — routes model ids to providers and hands out chat
 * clients. Routing is derived from provider prefixes: an id like
 * "cmd:deepseek/deepseek-v4-flash" belongs to the provider configured with
 * prefix "cmd:"; bare ids belong to the default-namespace provider.
 *
 * Clients are OpenAI-SDK-compatible for both wire formats: Anthropic models get
 * a facade that speaks the Messages API (see anthropic.ts), so call sites never
 * branch on the provider format.
 *
 * The pure `*With(providers, ...)` core is exported for tests; the module
 * wrappers read the latest config snapshot (see config.ts).
 */
import OpenAI from "openai";

import { createAnthropicCompatClient } from "./anthropic";
import { getProvidersSnapshot } from "./config";
import type { ProviderTypeBehaviors, ResolvedProvider, WireFormat } from "./types";
import { providerDefaultWireFormat } from "./wire";
import type { ProviderMeta } from "@/lib/chat-types";

export type ProviderRouting = { provider: ResolvedProvider; apiModelId: string };

/** Whether a provider is globally enabled and has a usable API key. */
function isProviderUsable(provider: ResolvedProvider): boolean {
  return provider.enabled !== false && provider.active;
}

/** The provider that owns bare (prefix-less) model ids, or null. */
export function defaultNamespaceProviderFor(
  providers: ResolvedProvider[],
): ResolvedProvider | null {
  const active = providers.filter(isProviderUsable);
  // A lone provider is the default namespace even if it carries a prefix —
  // this reproduces the legacy "only Neuralwatt configured" auto-prefixing.
  if (active.length === 1) return active[0];
  return active.find((p) => !p.config.prefix) ?? active[0] ?? null;
}

/** Whether a provider may be used/listed by the given viewer role. */
export function isProviderAllowedForViewer(
  provider: ResolvedProvider,
  isAdmin: boolean,
): boolean {
  return (
    provider.enabled !== false &&
    (isAdmin || provider.config.adminOnly !== true)
  );
}

/**
 * Whether a model id resolves to a provider the viewer is allowed to use.
 * Global `enabled: false` wins over the admin bypass (a disabled provider's
 * models are rejected for everyone, admins included). The admin-only toggle
 * is viewer-scoped: a model that routes to an admin-only provider is false for
 * non-admins. Unknown/unroutable ids stay true so the completion layer can
 * report its own descriptive "no provider configured" error.
 */
export function isModelAllowedForViewerWith(
  providers: ResolvedProvider[],
  modelId: string,
  isAdmin: boolean,
): boolean {
  const route = resolveProviderWith(providers, normalizeModelIdFor(providers, modelId));
  if (route && route.provider.enabled === false) return false;
  if (isAdmin) return true;
  return !route || route.provider.config.adminOnly !== true;
}

/** Snapshot-backed viewer access check for a model id. */
export function isModelAllowedForViewer(modelId: string, isAdmin: boolean): boolean {
  return isModelAllowedForViewerWith(getProvidersSnapshot(), modelId, isAdmin);
}

/** Longest-prefix match over ALL configured providers (active or not). */
function prefixedProviderFor(
  providers: ResolvedProvider[],
  modelId: string,
): ResolvedProvider | null {
  let best: ResolvedProvider | null = null;
  for (const p of providers) {
    const prefix = p.config.prefix;
    if (!prefix || !modelId.startsWith(prefix)) continue;
    if (!best || prefix.length > (best.config.prefix?.length ?? 0)) best = p;
  }
  return best;
}

/** Route a (already namespaced) model id to its provider. */
export function resolveProviderWith(
  providers: ResolvedProvider[],
  modelId: string,
): ProviderRouting | null {
  const prefixed = prefixedProviderFor(providers, modelId);
  if (prefixed) {
    return { provider: prefixed, apiModelId: modelId.slice(prefixed.config.prefix!.length) };
  }
  const owner = defaultNamespaceProviderFor(providers);
  if (!owner) return null;
  return { provider: owner, apiModelId: modelId };
}

/**
 * Normalize a configured/bare model id so it routes to the correct provider.
 * A model is only ever served by a prefixed provider when it carries that
 * prefix. Operators frequently set DEFAULT_MODEL (or the vision model env
 * vars) to a bare name of a prefixed provider; when that provider is the only
 * active one the id could never be served, so it is auto-prefixed.
 *
 * Behavior:
 *  - already-prefixed -> untouched
 *  - exactly one active provider with a prefix -> prefixed with it
 *  - otherwise -> untouched (bare ids = default-namespace provider)
 */
export function normalizeModelIdFor(providers: ResolvedProvider[], modelId: string): string {
  const id = (modelId ?? "").trim();
  if (!id) return id;
  if (prefixedProviderFor(providers, id)) return id;
  const active = providers.filter(isProviderUsable);
  if (active.length === 1) {
    const prefix = active[0].config.prefix;
    if (prefix) return `${prefix}${id}`;
  }
  return id;
}

/** Massaged model id to send to the chosen provider's API (prefix stripped). */
export function resolveApiModelIdFor(providers: ResolvedProvider[], modelId: string): string {
  const prefixed = prefixedProviderFor(providers, modelId);
  return prefixed ? modelId.slice(prefixed.config.prefix!.length) : modelId;
}

/** Whether the model's provider opted into a per-type behavior. */
export function hasModelBehaviorWith(
  providers: ResolvedProvider[],
  modelId: string,
  behavior: keyof ProviderTypeBehaviors,
): boolean {
  const provider = prefixedProviderFor(providers, modelId)
    ?? defaultNamespaceProviderFor(providers);
  return Boolean(provider?.behaviors[behavior]);
}

// ── Client cache ─────────────────────────────────────────────────────────────

const clientCache = new Map<string, OpenAI>();

/**
 * Chat client for a provider, cached by endpoint+key+headers+format
 * fingerprint. `wireFormat` is normally resolved per model by catalog.ts; when
 * omitted the provider's configured default is used.
 */
export function getClientFor(
  provider: ResolvedProvider,
  opts?: { omitHeaders?: string[]; wireFormat?: WireFormat },
): OpenAI {
  if (provider.enabled === false) {
    throw new Error(
      `Provider "${provider.config.displayName}" is disabled in the provider config — enable it to use its models.`,
    );
  }
  const wireFormat = opts?.wireFormat ?? providerDefaultWireFormat(provider);
  const headers = opts?.omitHeaders?.length
    ? Object.fromEntries(
        Object.entries(provider.config.headers ?? {}).filter(
          ([k]) => !opts.omitHeaders!.includes(k),
        ),
      )
    : provider.config.headers ?? {};
  const key = [
    wireFormat,
    provider.config.baseUrl,
    provider.config.apiKey,
    JSON.stringify(headers),
  ].join("|");
  let client = clientCache.get(key);
  if (!client) {
    if (clientCache.size > 32) clientCache.clear();
    client =
      wireFormat === "anthropic"
        ? createAnthropicCompatClient(provider, { omitHeaders: opts?.omitHeaders })
        : new OpenAI({
            apiKey: provider.config.apiKey || "missing",
            baseURL: provider.config.baseUrl,
            defaultHeaders: Object.keys(headers).length > 0 ? headers : undefined,
          });
    clientCache.set(key, client);
  }
  return client;
}

/**
 * Resolve and validate the provider for a model id, throwing a descriptive
 * error when nothing routes to it or its key is missing. For call sites that
 * need the provider object (e.g. createWithZdrFallback) instead of a client.
 */
export function requireProviderForModel(modelId: string): ResolvedProvider {
  const route = resolveProviderForModel(modelId);
  if (!route) {
    throw new Error(
      `No provider is configured for model "${modelId}". Add one to data/providers.json or set the provider API-key env vars.`,
    );
  }
  if (route.provider.enabled === false) {
    throw new Error(
      `Provider "${route.provider.config.displayName}" is disabled in the provider config — enable it to use its models.`,
    );
  }
  if (!route.provider.active) {
    throw new Error(
      `Provider "${route.provider.config.displayName}" has no API key configured — set apiKey/apiKeyEnv for it in the provider config (or the matching env var).`,
    );
  }
  return route.provider;
}

// ── Snapshot-backed wrappers (call sites use these) ──────────────────────────

export function resolveProviderForModel(modelId: string): ProviderRouting | null {
  return resolveProviderWith(getProvidersSnapshot(), modelId);
}

export function normalizeDefaultModel(modelId: string): string {
  return normalizeModelIdFor(getProvidersSnapshot(), modelId);
}

export function resolveApiModelId(modelId: string): string {
  return resolveApiModelIdFor(getProvidersSnapshot(), modelId);
}

export function hasModelBehavior(
  modelId: string,
  behavior: keyof ProviderTypeBehaviors,
): boolean {
  return hasModelBehaviorWith(getProvidersSnapshot(), modelId, behavior);
}

/**
 * Returns the OpenAI client that should serve completions for a given model.
 * Throws a descriptive error when no provider is configured/active — callers
 * surface it as the run's failure message.
 */
export function getOpenAIClientForModel(modelId: string): OpenAI {
  return getClientFor(requireProviderForModel(modelId));
}

/** Picker section metadata for the active providers, in config order. */
export function listProviders(isAdmin = true): ProviderMeta[] {
  const providers = getProvidersSnapshot().filter(
    (p) => p.active && isProviderAllowedForViewer(p, isAdmin),
  );

  const def = defaultNamespaceProviderFor(providers);
  return providers.map((p) => ({
    id: p.config.id,
    displayName: p.config.displayName,
    isDefault: p === def,
  }));
}
