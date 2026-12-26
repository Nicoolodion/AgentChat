/**
 * Provider system — shared types.
 *
 * A "provider" is an LLM API endpoint (NanoGPT, Neuralwatt, CommandCode, a
 * self-hosted vLLM gateway, ...). Most speak the OpenAI chat-completions wire
 * format; some also expose Anthropic Messages models on `/messages`. Providers
 * are configured in data/providers.json (hot-reloadable) and/or seeded from
 * legacy env vars; the registry routes model ids to them by prefix.
 */

/** Wire format used to talk to a model. */
export type WireFormat = "openai" | "anthropic";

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
   * metrics.
   */
  type?: string;
  /** Extra HTTP headers sent with every request (e.g. x-cmd-zdr for CommandCode). */
  headers?: Record<string, string>;
  /**
   * Global enable switch. `false` deactivates the provider for everyone,
   * including admins: it is hidden from every model picker, excluded from
   * catalog fetching/routing/default-namespace logic, and rejected at runtime.
   * Omitted/true keeps the provider active (subject to having an API key).
   */
  enabled?: boolean;
  /**
   * Restrict this provider to the configured admin account. Admin-only
   * providers and their models are hidden from every other user's model picker
   * and rejected by the user-facing completion/agent routes.
   */
  adminOnly?: boolean;
  /**
   * Default wire format for this provider's models. "openai" (chat
   * completions) when omitted. Set "anthropic" for a dedicated Messages API
   * endpoint; mixed providers normally keep "openai" here and are resolved
   * per model from the catalog's `supported_endpoints` metadata.
   */
  format?: WireFormat;
  /**
   * Per-model wire-format overrides, matched against the provider-stripped
   * model id. Keys are exact ids or glob patterns (`*` / `?`), e.g.
   * `{ "claude-*": "anthropic", "deepseek/*": "openai" }`. Takes precedence
   * over catalog metadata and `format`.
   */
  modelFormats?: Record<string, WireFormat>;
};

/** Per-type behavior flags a provider opts into via `type`. */
export type ProviderTypeBehaviors = {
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
  nanogpt: { detailedCatalog: true },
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
  /** Global enable switch (default true; explicit `enabled: false` deactivates). */
  enabled: boolean;
  /** apiKey resolved (incl. apiKeyEnv) and non-empty. Key presence only — independent of `enabled`. */
  active: boolean;
  behaviors: ProviderTypeBehaviors;
};
