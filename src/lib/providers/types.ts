/**
 * Provider system — shared types.
 *
 * A "provider" is any OpenAI-compatible chat-completions endpoint (NanoGPT,
 * Neuralwatt, CommandCode, a self-hosted vLLM gateway, ...). Providers are
 * configured in data/providers.json (hot-reloadable) and/or seeded from
 * legacy env vars; the registry routes model ids to them by prefix.
 */

export type ProviderConfig = {
  /** Unique slug, e.g. "commandcode". Used as ModelInfo.source + UI grouping key. */
  id: string;
  /** Human label shown in the model picker. */
  displayName: string;
  /** OpenAI-compatible API root, e.g. https://api.commandcode.ai/provider/v1 */
  baseUrl: string;
  /** Bearer key. Empty => provider is inactive (never routed or cataloged). */
  apiKey: string;
  /** Alternative to `apiKey`: read the key from this env var at load time. */
  apiKeyEnv?: string;
  /**
   * Model-id namespace, WITH trailing colon (e.g. "cmd:"). Prefixed ids route
   * to this provider and the prefix is stripped before the API call.
   * Omitted => this provider owns bare ids (at most one such provider).
   */
  prefix?: string;
  /**
   * Optional behavior tag. Unknown/omitted = plain OpenAI-compatible. Known
   * types (see TYPE_BEHAVIORS) opt into provider-specific quirks like energy
   * metrics or the `:online` web-search suffix.
   */
  type?: string;
  /** Extra HTTP headers sent with every request (e.g. x-cmd-zdr for CommandCode). */
  headers?: Record<string, string>;
  /** Wire format. Only "openai" is supported today; "anthropic" is reserved. */
  format?: "openai" | "anthropic";
};

/** Per-type behavior flags a provider opts into via `type`. */
export type ProviderTypeBehaviors = {
  /** Supports the NanoGPT `:online` model-id suffix for web search. */
  webSearchSuffix?: boolean;
  /** Fetch /models?detailed=true (NanoGPT-style rich catalog). */
  detailedCatalog?: boolean;
  /** Stream chunks carry an `energy` usage object (Neuralwatt). */
  energyMetrics?: boolean;
  /** Streamed reasoning can be wrapped in sentinel characters (Neuralwatt). */
  sentinelReasoningSplitter?: boolean;
  /** /models returns Neuralwatt-style metadata.pricing rows. */
  metadataPricingCatalog?: boolean;
};

const TYPE_BEHAVIORS: Record<string, ProviderTypeBehaviors> = {
  nanogpt: { webSearchSuffix: true, detailedCatalog: true },
  neuralwatt: {
    energyMetrics: true,
    sentinelReasoningSplitter: true,
    metadataPricingCatalog: true,
  },
};

/** Behavior flags for a provider `type`; unknown/omitted types are plain OpenAI-compatible. */
export function getProviderBehaviors(type: string | undefined): ProviderTypeBehaviors {
  return (type && TYPE_BEHAVIORS[type]) || {};
}

/** A provider config joined with its derived behavior flags + active state. */
export type ResolvedProvider = {
  config: ProviderConfig;
  /** apiKey resolved (incl. apiKeyEnv) and non-empty. */
  active: boolean;
  behaviors: ProviderTypeBehaviors;
};
