/**
 * Wire-format resolution (pure).
 *
 * A single provider can expose both OpenAI chat-completions models and
 * Anthropic Messages models (CommandCode does exactly this: its catalog rows
 * carry `supported_endpoints`). Resolution order:
 *
 *   1. explicit `modelFormats` override on the provider (exact or glob)
 *   2. catalog metadata (`supported_endpoints`, resolved by catalog.ts)
 *   3. the provider's `format` default ("openai" when omitted)
 *
 * Only steps 1 and 3 are pure; catalog.ts composes step 2 with these helpers.
 */
import type { ProviderConfig, ResolvedProvider, WireFormat } from "./types";

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const body = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${body}$`, "i");
}

/** Explicit per-model override for a provider-stripped model id, if any. */
export function matchModelFormatOverride(
  provider: ResolvedProvider | ProviderConfig,
  apiModelId: string,
): WireFormat | undefined {
  const config = "config" in provider ? provider.config : provider;
  const table = config.modelFormats;
  if (!table) return undefined;
  const id = apiModelId.trim();
  if (!id) return undefined;

  // Exact matches win regardless of enumeration order.
  for (const [pattern, format] of Object.entries(table)) {
    if (pattern.toLowerCase() === id.toLowerCase()) return format;
  }

  // Then the most specific (longest) matching glob.
  let best: { pattern: string; format: WireFormat } | undefined;
  for (const [pattern, format] of Object.entries(table)) {
    if (!globToRegExp(pattern).test(id)) continue;
    if (!best || pattern.length > best.pattern.length) best = { pattern, format };
  }
  return best?.format;
}

/** The provider-wide default format. */
export function providerDefaultWireFormat(provider: ResolvedProvider | ProviderConfig): WireFormat {
  const config = "config" in provider ? provider.config : provider;
  return config.format ?? "openai";
}

/** Resolve without catalog metadata (config override wins over the default). */
export function resolveProviderWireFormat(
  provider: ResolvedProvider,
  apiModelId: string,
): WireFormat {
  return matchModelFormatOverride(provider, apiModelId) ?? providerDefaultWireFormat(provider);
}

/** Read a provider catalog row's advertised endpoints, if present. */
export function wireFormatFromEndpoints(endpoints: unknown): WireFormat | undefined {
  if (!Array.isArray(endpoints)) return undefined;
  const normalized = endpoints
    .filter((e): e is string => typeof e === "string")
    .map((e) => e.trim().toLowerCase());
  const hasMessages = normalized.some(
    (e) => e === "/messages" || e === "messages" || e.endsWith("/messages"),
  );
  const hasChat = normalized.some(
    (e) => e.includes("/chat/completions") || e === "chat/completions",
  );
  if (hasMessages && !hasChat) return "anthropic";
  if (hasChat && !hasMessages) return "openai";
  // Both (or neither) advertised: let the provider default decide.
  return undefined;
}
