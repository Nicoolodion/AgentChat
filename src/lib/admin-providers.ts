/**
 * Admin-facing provider views. API keys are never sent to the browser — only
 * a boolean telling the UI whether a usable key is configured.
 */
import { getProvidersSnapshot, readProviderConfigFile, reloadProviders } from "@/lib/providers";

export type AdminProviderView = {
  id: string;
  displayName: string;
  baseUrl: string;
  prefix: string;
  type: string;
  format: "openai" | "anthropic";
  modelFormats: Record<string, "openai" | "anthropic">;
  apiKeyEnv: string;
  headers: Record<string, string>;
  enabled: boolean;
  adminOnly: boolean;
  hasApiKey: boolean;
  active: boolean;
};

export async function listProvidersForAdmin(): Promise<AdminProviderView[]> {
  await reloadProviders();
  const entries = await readProviderConfigFile();
  const activeById = new Map(getProvidersSnapshot().map((p) => [p.config.id, p.active]));

  return entries.map((entry) => {
    // Mirror resolveApiKey: an env var wins when present, but a stored key is
    // still used as a fallback when the env var is unset.
    const key =
      (entry.apiKeyEnv ? process.env[entry.apiKeyEnv]?.trim() ?? "" : "") ||
      entry.apiKey ||
      "";
    return {
      id: entry.id,
      displayName: entry.displayName,
      baseUrl: entry.baseUrl,
      prefix: entry.prefix ?? "",
      type: entry.type ?? "",
      format: entry.format ?? "openai",
      modelFormats: entry.modelFormats ?? {},
      apiKeyEnv: entry.apiKeyEnv ?? "",
      headers: entry.headers ?? {},
      enabled: entry.enabled !== false,
      adminOnly: entry.adminOnly === true,
      hasApiKey: Boolean(key),
      active: activeById.get(entry.id) ?? false,
    };
  });
}
