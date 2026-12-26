/** Normalized token/usage block carried by inference + agent events. */

export type NativeUsage = {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  energyJoules?: number;
  energyKwh?: number;
  energyDurationSeconds?: number;
  providerModel?: string;
  ttftMs?: number;
  avgTokensPerSecond?: number;
};

export function mergeUsage(a: NativeUsage, b: NativeUsage): NativeUsage {
  const out: NativeUsage = { ...a };
  for (const key of [
    "promptTokens",
    "completionTokens",
    "totalTokens",
    "cachedTokens",
    "energyJoules",
    "energyKwh",
    "energyDurationSeconds",
  ] as const) {
    const value = b[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  if (b.providerModel) out.providerModel = b.providerModel;
  if (typeof b.ttftMs === "number") out.ttftMs = b.ttftMs;
  if (typeof b.avgTokensPerSecond === "number") out.avgTokensPerSecond = b.avgTokensPerSecond;
  return out;
}
