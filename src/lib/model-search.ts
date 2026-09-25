/**
 * Model search matching — shared by the server catalog filter (/api/models)
 * and the client-side picker filters so both behave identically.
 *
 * A query is split on whitespace; every term must appear (case-insensitive)
 * somewhere in id / display name / provider / source. This makes
 * "kimi flash" match "moonshotai/kimi-k2.7-flash" regardless of order.
 */

export type ModelSearchFields = {
  id: string;
  displayName?: string;
  provider?: string;
  source?: string;
};

function tokenize(query: string): string[] {
  return (query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** Whether a model matches every term of the tokenized query. */
export function matchesModelTokens(model: ModelSearchFields, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const haystack =
    `${model.id} ${model.displayName ?? ""} ${model.provider ?? ""} ${model.source ?? ""}`.toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

/** Filter a model list by a free-text query (all terms must match, any order). */
export function filterModelsByQuery<T extends ModelSearchFields>(models: T[], query: string): T[] {
  const tokens = tokenize(query);
  if (tokens.length === 0) return models;
  return models.filter((model) => matchesModelTokens(model, tokens));
}
