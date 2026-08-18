/**
 * Per-model capability policy for the agent loop.
 *
 * Decides whether a model may run several independent tool calls in one turn
 * (`parallel_tool_calls`). Like resolveModelContextLength, the policy is
 * derived from the provider-reported catalog metadata when available
 * (ModelInfo.supportsParallelTools), falling back to a heuristic on the model
 * id for models/catalogs that do not advertise the capability.
 *
 * Env override:
 *   AGENT_PARALLEL_TOOL_CALLS=on    always parallel
 *   AGENT_PARALLEL_TOOL_CALLS=off   always sequential
 *   AGENT_PARALLEL_TOOL_CALLS=auto  (default) use catalog/heuristic
 */

import type { ModelInfo } from "@/lib/chat-types";
import { lookupCachedModel } from "@/lib/nanogpt";

export type ParallelToolCallsMode = "on" | "off" | "auto";

// Models known NOT to support parallel tool calls even though they otherwise
// look like OpenAI-compatible models. Keyed on a case-insensitive substring of
// the (provider-stripped) model id.
const PARALLEL_DISABLED_HINTS = [
  "o1",        // OpenAI o1 family: no parallel function calling
  "o3",        // OpenAI o3 family (reasoning models)
  "gpt-4o-mini", // some older mini variants mishandle parallel tool_calls
];

/**
 * Resolve whether the model may run multiple tool calls per turn.
 * Uses the provider-reported catalog flag when present; otherwise a heuristic
 * on the model id. When the catalog is cold (no cache yet) the heuristic still
 * applies, so this is safe to call from the hot loop.
 *
 * The override is read from process.env directly (not the parsed `env` object)
 * so runtime configuration changes are honored and tests can set it per-case.
 */
export function supportsParallelToolCalls(modelId: string): boolean {
  const override = (process.env.AGENT_PARALLEL_TOOL_CALLS ?? "auto").toLowerCase();
  if (override === "on") return true;
  if (override === "off") return false;

  // Provider-reported capability wins when known.
  const info: ModelInfo | undefined = lookupCachedModel(modelId);
  if (info?.supportsParallelTools !== undefined) return info.supportsParallelTools;

  const bare = modelId.replace(/^neuralwatt:/, "").toLowerCase();
  for (const hint of PARALLEL_DISABLED_HINTS) {
    if (bare.includes(hint)) return false;
  }
  // Default: modern OpenAI-compatible tool-calling models support parallel
  // calls. This is the safe default for the two providers in use (NanoGPT +
  // Neuralwatt), which both advertise tool support.
  return true;
}

/** Effective concurrency cap for a parallel tool batch. */
export function parallelToolConcurrency(): number {
  const n = Number(process.env.AGENT_PARALLEL_TOOL_CONCURRENCY);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 4;
}
