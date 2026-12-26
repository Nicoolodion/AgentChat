/**
 * Provider catalog — fetches and normalizes each provider's /models list.
 *
 * Row shapes differ per provider type:
 *  - metadataPricingCatalog (Neuralwatt): rich metadata.pricing rows
 *  - everything else (NanoGPT detailed, CommandCode, generic OpenAI-ish):
 *    plain { data: [{ id, ... }] } rows normalized generically
 *
 * The combined catalog feeds the model picker (/api/models) and the capability
 * lookups below. It is cached for a short TTL keyed to the provider snapshot,
 * so repeated/filtered searches do not refetch every provider on every call;
 * a provider-config change invalidates the cache immediately.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { ModelInfo, ReasoningEffort } from "@/lib/chat-types";
import { getAppSettings, reloadAppSettings } from "@/lib/app-settings";
import { env } from "@/lib/env";
import { filterModelsByQuery } from "@/lib/model-search";

import { getProvidersSnapshot, reloadProviders } from "./config";
import { isModelAllowedForViewer, normalizeDefaultModel, resolveProviderForModel } from "./registry";
import type { ResolvedProvider, WireFormat } from "./types";
import {
  matchModelFormatOverride,
  providerDefaultWireFormat,
  wireFormatFromEndpoints,
} from "./wire";

/** Hard cap on a single provider's /models request so one hung endpoint cannot stall the picker. */
const PROVIDER_FETCH_TIMEOUT_MS = 15_000;

// ── Row shapes ───────────────────────────────────────────────────────────────

type OpenAIModelRow = {
  id: string;
  name?: string;
  owned_by?: string;
  provider?: string;
  context_length?: number;
  contextWindow?: number;
  input_token_limit?: number;
  /**
   * CommandCode-style endpoint advertisement. Mixed providers list OpenAI
   * models with "/chat/completions" and Anthropic models with "/messages";
   * this is the authoritative per-model wire-format signal.
   */
  supported_endpoints?: string[];
  supportedEndpoints?: string[];
  endpoints?: string[];
  capabilities?: {
    vision?: boolean;
    tools?: boolean;
  };
};

type NeuralwattModelRow = {
  id: string;
  object?: string;
  created?: number;
  owned_by?: string;
  max_model_len?: number;
  metadata?: {
    display_name?: string;
    description?: string | null;
    provider?: string;
    huggingface_id?: string | null;
    pricing?: {
      input_per_million?: number;
      output_per_million?: number;
      cached_input_per_million?: number | null;
      cached_output_per_million?: number | null;
      currency?: string;
      pricing_tbd?: boolean;
    };
    capabilities?: {
      tools?: boolean;
      json_mode?: boolean;
      vision?: boolean;
      reasoning?: boolean;
      reasoning_effort?: boolean;
      streaming?: boolean;
      system_role?: boolean;
      developer_role?: boolean;
      parallel_tools?: boolean;
    };
    limits?: {
      max_context_length?: number | null;
      max_output_tokens?: number | null;
      max_images?: number | null;
    };
    deprecated?: boolean;
    deprecated_message?: string | null;
  };
};

// ── Normalizers ──────────────────────────────────────────────────────────────

function normalizeGenericRow(row: OpenAIModelRow, provider: ResolvedProvider): ModelInfo {
  const contextLength =
    row.context_length ?? row.contextWindow ?? row.input_token_limit ?? undefined;
  const display = row.name ?? row.id;
  const detectedWireFormat = wireFormatFromEndpoints(
    row.supported_endpoints ?? row.supportedEndpoints ?? row.endpoints,
  );
  const wireFormat =
    matchModelFormatOverride(provider, row.id) ??
    detectedWireFormat ??
    (provider.config.format === "anthropic" ? "anthropic" : undefined);

  return {
    // Namespace the id with the provider prefix so the cataloged model routes
    // back to THIS provider when selected (a bare id would fall through to the
    // default-namespace provider — e.g. CommandCode models landing on NanoGPT).
    id: `${provider.config.prefix ?? ""}${row.id}`,
    name: display,
    displayName: display,
    provider: row.provider ?? row.owned_by ?? provider.config.id,
    source: provider.config.id,
    contextLength,
    supportsVision: row.capabilities?.vision,
    supportsTools: row.capabilities?.tools,
    wireFormat,
  };
}

function normalizeNeuralwattRow(row: NeuralwattModelRow, provider: ResolvedProvider): ModelInfo {
  const meta = row.metadata ?? {};
  const caps = meta.capabilities ?? {};
  const pricing = meta.pricing ?? {};
  const limits = meta.limits ?? {};

  const contextLength =
    limits.max_context_length ?? row.max_model_len ?? undefined;
  const display = meta.display_name ?? row.id;

  return {
    id: `${provider.config.prefix ?? ""}${row.id}`,
    name: display,
    displayName: display,
    provider: meta.provider ?? row.owned_by ?? provider.config.id,
    source: provider.config.id,
    description: meta.description ?? undefined,
    contextLength: contextLength ?? undefined,
    wireFormat:
      matchModelFormatOverride(provider, row.id) ??
      (provider.config.format === "anthropic" ? "anthropic" : undefined),
    supportsVision: caps.vision,
    supportsTools: caps.tools,
    supportsJsonMode: caps.json_mode,
    supportsReasoning: caps.reasoning,
    supportsReasoningEffort: caps.reasoning_effort,
    supportsStreaming: caps.streaming,
    supportsParallelTools: caps.parallel_tools,
    maxOutputTokens: limits.max_output_tokens ?? undefined,
    maxImages: limits.max_images ?? undefined,
    inputPricePerMillion: pricing.input_per_million,
    outputPricePerMillion: pricing.output_per_million,
    cachedInputPricePerMillion: pricing.cached_input_per_million ?? null,
    pricingTbd: pricing.pricing_tbd,
    deprecated: meta.deprecated,
  };
}

// ── Fetching ─────────────────────────────────────────────────────────────────

/** Fetch one provider's /models list, normalized to ModelInfo. */
export async function fetchProviderModels(
  provider: ResolvedProvider,
  filter?: string,
): Promise<ModelInfo[]> {
  const search = (filter ?? "").trim().toLowerCase();
  if (provider.enabled === false || !provider.active) return [];

  const url =
    `${provider.config.baseUrl}/models` +
    (provider.behaviors.detailedCatalog ? "?detailed=true" : "");
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${provider.config.apiKey}`,
      // Dedicated Anthropic endpoints authenticate /models with x-api-key and
      // require the version header. Mixed providers keep their Bearer-only
      // catalog (sending x-api-key there is harmless but unnecessary).
      ...(provider.config.format === "anthropic"
        ? { "x-api-key": provider.config.apiKey, "anthropic-version": "2023-06-01" }
        : {}),
      "Content-Type": "application/json",
      ...(provider.config.headers ?? {}),
    },
    cache: "no-store",
    signal: AbortSignal.timeout(PROVIDER_FETCH_TIMEOUT_MS),
  });

  if (!response.ok) {
    console.warn(`[Providers] Could not fetch ${provider.config.displayName} model list (${response.status}).`);
    return [];
  }

  const json = (await response.json()) as { data?: unknown[] };
  const rawRows = Array.isArray(json.data) ? json.data : [];
  // Provider catalogs are external input: skip malformed rows instead of
  // creating "cmd:undefined" entries or letting one bad row (null) throw and
  // discard the provider's whole list.
  const rows = rawRows.filter(
    (row): row is Record<string, unknown> =>
      typeof row === "object" &&
      row !== null &&
      typeof (row as { id?: unknown }).id === "string" &&
      (row as { id: string }).id.trim().length > 0,
  );

  const models = provider.behaviors.metadataPricingCatalog
    ? rows
        .map((row) => normalizeNeuralwattRow(row as NeuralwattModelRow, provider))
        .filter((m) => !m.deprecated)
    : rows.map((row) => normalizeGenericRow(row as unknown as OpenAIModelRow, provider));

  return filterModelsByQuery(models, search);
}

/**
 * Fetch every active provider's catalog in parallel and dedupe by id. No
 * caching — callers go through fetchModelCatalog() for the cached list.
 */
async function fetchCombinedCatalogUncached(): Promise<ModelInfo[]> {
  const providers = getProvidersSnapshot().filter(
    (p) => p.enabled !== false && p.active,
  );

  const lists = await Promise.all(
    providers.map((p) => fetchProviderModels(p).catch(() => [] as ModelInfo[])),
  );

  const byId = new Map<string, ModelInfo>();
  for (const list of lists) {
    for (const m of list) {
      if (!byId.has(m.id)) byId.set(m.id, m);
    }
  }
  return [...byId.values()];
}

/**
 * Combined catalog for the model picker, optionally filtered. Served from the
 * short-TTL cache (see fetchModelCatalog) so searches — including one request
 * per keystroke — never refetch every provider. When nothing is fetchable,
 * surface the configured default model (normalized to its provider prefix) so
 * the picker and the frontend's "first model" fallback stay meaningful.
 */
export async function fetchAllModels(
  filter?: string,
  opts?: { isAdmin?: boolean },
): Promise<ModelInfo[]> {
  await reloadProviders();
  await reloadAppSettings();

  const isAdmin = opts?.isAdmin ?? true;
  const catalog = await fetchModelCatalog();
  // The cache holds every provider's catalog; visibility is applied per
  // request (for admins too, so a stale cached list immediately hides models
  // from a newly disabled provider).
  const providersById = new Map(getProvidersSnapshot().map((p) => [p.config.id, p]));
  const visible = catalog.filter((model) => {
    const source = model.source ? providersById.get(model.source) : undefined;
    if (source && source.enabled === false) return false;
    return isModelAllowedForViewer(model.id, isAdmin);
  });

  if (visible.length === 0) {
    const placeholder = normalizeDefaultModel(getAppSettings().models.default);
    const route = resolveProviderForModel(placeholder);
    // Never surface a configured default as a sole placeholder when no usable
    // provider can route it (e.g. its provider was globally disabled).
    if (
      !route ||
      route.provider.enabled === false ||
      !route.provider.active ||
      !isModelAllowedForViewer(placeholder, isAdmin)
    ) {
      return [];
    }
    if (filterModelsByQuery([{ id: placeholder, displayName: placeholder }], filter ?? "").length === 0) {
      return [];
    }
    return [{ id: placeholder, name: placeholder, displayName: placeholder }];
  }

  return filterModelsByQuery(visible, filter ?? "");
}

/**
 * The default model to use for a viewer, falling back to the first model their
 * visible catalog exposes when the configured default belongs to an admin-only
 * provider. Returns "" when no accessible model exists.
 */
export async function resolveDefaultModelForViewer(isAdmin: boolean): Promise<string> {
  // The admin-only access check below reads the provider snapshot; refresh it so
  // a cold/stale process does not treat an unroutable id as allowed.
  await reloadProviders();
  await reloadAppSettings();
  const configured = normalizeDefaultModel(getAppSettings().models.default);
  if (isModelAllowedForViewer(configured, isAdmin)) return configured;

  const models = await fetchAllModels(undefined, { isAdmin });
  return models[0]?.id ?? "";
}

// ── Combined catalog cache (memory + disk, stale-while-revalidate) ───────────
//
// Two tiers so /api/models is effectively never blocked on provider latency:
//   1. memory — instant, keyed to the provider snapshot
//   2. disk   — survives restarts, so a cold process still paints immediately
// When the memory entry is missing/stale we serve the best available snapshot
// right away and revalidate every active provider in the background (single
// flight). Freshness is a background concern, not a request-blocking one.

let catalogCache: {
  ts: number;
  models: ModelInfo[];
  /**
   * Provider snapshot the list was built from. reloadProviders() swaps the
   * array reference whenever the config file changes, so a provider edit
   * invalidates the cache immediately instead of waiting out the TTL.
   */
  providersRef: ResolvedProvider[];
} | null = null;
const CATALOG_TTL_MS = 60_000;

let diskLoadPromise: Promise<void> | null = null;
let revalidateInFlight: Promise<void> | null = null;

function catalogCachePath(): string {
  return join(env.DATA_DIR, "models-cache.json");
}

/** Disk persistence is a production optimization; tests stay hermetic. */
function diskCacheEnabled(): boolean {
  return process.env.NODE_ENV !== "test";
}

/**
 * Load the persisted catalog once per process (single flight). Never throws: a
 * missing or corrupt file just means "no stale snapshot available".
 */
function ensureDiskCatalogLoaded(): Promise<void> {
  if (!diskCacheEnabled()) return Promise.resolve();
  if (!diskLoadPromise) diskLoadPromise = loadDiskCatalogOnce();
  return diskLoadPromise;
}

async function loadDiskCatalogOnce(): Promise<void> {
  try {
    const raw = await readFile(catalogCachePath(), "utf8");
    const parsed = JSON.parse(raw) as { v?: number; ts?: number; models?: ModelInfo[] };
    if (parsed?.v === 1 && Array.isArray(parsed.models) && parsed.models.length > 0) {
      // Prefer anything already fetched live during this process; the disk copy
      // is only a cold-start paint.
      if (!catalogCache) {
        catalogCache = {
          ts: typeof parsed.ts === "number" ? parsed.ts : 0,
          models: parsed.models,
          providersRef: getProvidersSnapshot(),
        };
      }
    }
  } catch {
    // absent / unreadable / malformed — ignore
  }
}

/** Best-effort atomic write; failures must never break the request path. */
function persistCatalog(models: ModelInfo[], ts: number): void {
  if (!diskCacheEnabled() || models.length === 0) return;
  const file = catalogCachePath();
  void (async () => {
    try {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}`;
      await writeFile(tmp, `${JSON.stringify({ v: 1, ts, models })}\n`, "utf8");
      await rename(tmp, file);
    } catch {
      // disk full / read-only volume — memory cache still serves.
    }
  })();
}

/** Revalidate every provider once, in the background, and republish the result. */
function revalidateCatalog(providersRef: ResolvedProvider[]): void {
  if (revalidateInFlight) return;
  revalidateInFlight = (async () => {
    try {
      const models = await fetchCombinedCatalogUncached();
      if (models.length > 0) {
        const ts = Date.now();
        catalogCache = { ts, models, providersRef };
        persistCatalog(models, ts);
      }
    } catch {
      // keep serving the stale snapshot
    } finally {
      revalidateInFlight = null;
    }
  })();
}

/**
 * Cached combined catalog — used by /api/models and the capability lookups.
 * Serves the freshest available snapshot immediately and revalidates in the
 * background; only a truly cold cache (no memory, no disk) awaits the network.
 */
export async function fetchModelCatalog(): Promise<ModelInfo[]> {
  await reloadProviders();
  const providersRef = getProvidersSnapshot();
  const now = Date.now();
  const fresh =
    catalogCache &&
    catalogCache.providersRef === providersRef &&
    now - catalogCache.ts < CATALOG_TTL_MS;
  if (fresh) {
    return catalogCache!.models;
  }

  await ensureDiskCatalogLoaded();
  if (catalogCache) {
    // Stale snapshot (memory or disk): serve now, refresh behind the request.
    revalidateCatalog(providersRef);
    return catalogCache.models;
  }

  // Cold start with nothing cached: the one case we must await.
  const models = await fetchCombinedCatalogUncached();
  if (models.length > 0) {
    const ts = Date.now();
    catalogCache = { ts, models, providersRef };
    persistCatalog(models, ts);
    return models;
  }
  return models;
}

/** Find a model in the (cached) combined catalog. Synchronous lookup only. */
export function lookupCachedModel(modelId: string): ModelInfo | undefined {
  if (!catalogCache) return undefined;
  return catalogCache.models.find((m) => m.id === modelId);
}

/**
 * Resolve the wire format a model must be called with.
 *
 * Order: explicit provider `modelFormats` override > catalog
 * `supported_endpoints` metadata > the provider's `format` default. The disk
 * catalog is loaded first (cheap, local) so a cold process still knows which
 * models are Anthropic-only after any previous catalog fetch.
 */
export async function resolveWireFormatForModel(modelId: string): Promise<WireFormat> {
  const normalized = normalizeDefaultModel(modelId);
  const route = resolveProviderForModel(normalized);
  if (!route) return "openai";

  const override = matchModelFormatOverride(route.provider, route.apiModelId);
  if (override) return override;

  await ensureDiskCatalogLoaded();
  let cached = catalogCache?.models.find((m) => m.id === normalized);
  if (!cached?.wireFormat) {
    // Cold cache (fresh process, headless run that never hit /api/models): fetch
    // the catalog once so a mixed provider's /messages-only model is not sent to
    // the OpenAI endpoint. Best-effort — a fetch failure falls back to the
    // provider default.
    const models = await fetchModelCatalog().catch(() => null);
    cached = models?.find((m) => m.id === normalized) ?? cached;
  }
  if (cached?.wireFormat) return cached.wireFormat;

  return providerDefaultWireFormat(route.provider);
}

/**
 * Epoch ms of the snapshot currently being served (0 when nothing is cached).
 * Lets callers surface how stale the served catalog is.
 */
export function getCatalogCachedAt(): number {
  return catalogCache?.ts ?? 0;
}

/** Resolve the context window (in tokens) for a model id, best-effort. */
export async function resolveModelContextLength(modelId: string): Promise<number | undefined> {
  // Accept bare and namespaced ids: the catalog keys models by their
  // provider-prefixed id, but callers may hold either form.
  const normalized = normalizeDefaultModel(modelId);
  const cached = lookupCachedModel(normalized) ?? lookupCachedModel(modelId);
  if (cached) return cached.contextLength;

  const models = await fetchModelCatalog().catch(() => [] as ModelInfo[]);
  return (
    models.find((m) => m.id === normalized)?.contextLength ??
    models.find((m) => m.id === modelId)?.contextLength
  );
}

/**
 * Returns the reasoning_effort value to actually send (or undefined to let the
 * provider use its default). The capability is resolved against the combined
 * model catalog so we never send reasoning_effort to a model that doesn't
 * advertise support for it.
 */
export async function resolveReasoningEffort(
  modelId: string,
  effort: ReasoningEffort | undefined,
): Promise<ReasoningEffort | undefined> {
  if (!effort) return undefined;
  const info = lookupCachedModel(modelId)
    ?? (await fetchModelCatalog().catch(() => [] as ModelInfo[])).find((m) => m.id === modelId);
  return info?.supportsReasoningEffort ? effort : undefined;
}

/** Synchronous variant — only valid after the catalog cache is warm. */
export function isReasoningEffortSupported(modelId: string): boolean {
  return Boolean(lookupCachedModel(modelId)?.supportsReasoningEffort);
}
