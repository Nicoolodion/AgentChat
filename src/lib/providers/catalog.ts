/**
 * Provider catalog — fetches and normalizes each provider's /models list.
 *
 * Row shapes differ per provider type:
 *  - metadataPricingCatalog (Neuralwatt): rich metadata.pricing rows
 *  - everything else (NanoGPT detailed, CommandCode, generic OpenAI-ish):
 *    plain { data: [{ id, ... }] } rows normalized generically
 *
 * The combined catalog feeds the model picker (/api/models, uncached per
 * request so search filtering is live) and the capability lookups below
 * (60s TTL cache, shared with the agent orchestrator's hot loop).
 */
import type { ModelInfo, ReasoningEffort } from "@/lib/chat-types";
import { getAppSettings, reloadAppSettings } from "@/lib/app-settings";

import { getProvidersSnapshot, reloadProviders } from "./config";
import { normalizeDefaultModel } from "./registry";
import type { ResolvedProvider } from "./types";

// ── Row shapes ───────────────────────────────────────────────────────────────

type OpenAIModelRow = {
  id: string;
  name?: string;
  owned_by?: string;
  provider?: string;
  context_length?: number;
  contextWindow?: number;
  input_token_limit?: number;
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

function matchesSearch(m: ModelInfo, search: string): boolean {
  return (
    m.id.toLowerCase().includes(search) ||
    m.displayName.toLowerCase().includes(search) ||
    (m.provider ?? "").toLowerCase().includes(search)
  );
}

// ── Fetching ─────────────────────────────────────────────────────────────────

/** Fetch one provider's /models list, normalized to ModelInfo. */
export async function fetchProviderModels(
  provider: ResolvedProvider,
  filter?: string,
): Promise<ModelInfo[]> {
  const search = (filter ?? "").trim().toLowerCase();
  if (!provider.active) return [];

  const url =
    `${provider.config.baseUrl}/models` +
    (provider.behaviors.detailedCatalog ? "?detailed=true" : "");
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${provider.config.apiKey}`,
      "Content-Type": "application/json",
      ...(provider.config.headers ?? {}),
    },
    cache: "no-store",
  });

  if (!response.ok) {
    console.warn(`[Providers] Could not fetch ${provider.config.displayName} model list (${response.status}).`);
    return [];
  }

  const json = (await response.json()) as { data?: unknown[] };
  const rows = Array.isArray(json.data) ? json.data : [];

  const models = provider.behaviors.metadataPricingCatalog
    ? rows
        .map((row) => normalizeNeuralwattRow(row as NeuralwattModelRow, provider))
        .filter((m) => !m.deprecated)
    : rows.map((row) => normalizeGenericRow(row as OpenAIModelRow, provider));

  return search ? models.filter((m) => matchesSearch(m, search)) : models;
}

/**
 * Fetch every active provider's catalog in parallel, dedupe by id and return
 * the combined list. When nothing is fetchable, surface the configured
 * DEFAULT_MODEL (normalized to its provider prefix) so the picker and the
 * frontend's "first model" fallback stay meaningful.
 */
export async function fetchAllModels(filter?: string): Promise<ModelInfo[]> {
  await reloadProviders();
  await reloadAppSettings();
  const search = (filter ?? "").trim().toLowerCase();
  const providers = getProvidersSnapshot().filter((p) => p.active);

  const lists = await Promise.all(
    providers.map((p) => fetchProviderModels(p).catch(() => [] as ModelInfo[])),
  );

  const byId = new Map<string, ModelInfo>();
  for (const list of lists) {
    for (const m of list) {
      if (!byId.has(m.id)) byId.set(m.id, m);
    }
  }
  const models = [...byId.values()];
  if (models.length > 0) return models;

  const placeholder = normalizeDefaultModel(getAppSettings().models.default);
  if (search && !placeholder.toLowerCase().includes(search)) return [];
  return [{ id: placeholder, name: placeholder, displayName: placeholder }];
}

// ── Combined catalog cache (server-side, short TTL) ──────────────────────────

let catalogCache: { ts: number; models: ModelInfo[] } | null = null;
const CATALOG_TTL_MS = 60_000;

/** Cached combined catalog — used by the capability lookups below. */
export async function fetchModelCatalog(): Promise<ModelInfo[]> {
  await reloadProviders();
  const now = Date.now();
  if (catalogCache && now - catalogCache.ts < CATALOG_TTL_MS) {
    return catalogCache.models;
  }

  const models = await fetchAllModels();
  // Only cache non-empty results; an all-providers-down blip keeps serving
  // the stale list instead of wiping capability metadata.
  if (models.length > 0) {
    catalogCache = { ts: now, models };
    return models;
  }
  if (catalogCache) {
    return catalogCache.models;
  }
  return models;
}

/** Find a model in the (cached) combined catalog. Synchronous lookup only. */
export function lookupCachedModel(modelId: string): ModelInfo | undefined {
  if (!catalogCache) return undefined;
  return catalogCache.models.find((m) => m.id === modelId);
}

/** Resolve the context window (in tokens) for a model id, best-effort. */
export async function resolveModelContextLength(modelId: string): Promise<number | undefined> {
  const cached = lookupCachedModel(modelId);
  if (cached) return cached.contextLength;

  const models = await fetchModelCatalog().catch(() => [] as ModelInfo[]);
  return models.find((m) => m.id === modelId)?.contextLength;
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
