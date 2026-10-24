import { NextResponse } from "next/server";

import { isAdminIdentity } from "@/lib/admin";
import { getAppSettings, reloadAppSettings } from "@/lib/app-settings";
import {
  fetchAllModels,
  getCatalogCachedAt,
  isModelAllowedForViewer,
  listProviders,
  normalizeDefaultModel,
} from "@/lib/providers";
import { resolveAuthContext } from "@/lib/auth";

export async function GET(request: Request) {
  const auth = await resolveAuthContext(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const search = searchParams.get("search") ?? "";
    const isAdmin = isAdminIdentity(auth);

    await reloadAppSettings();
    const models = await fetchAllModels(search, { isAdmin });
    // Picker section metadata (id, label, default flag) in config order — the
    // UI groups models by these instead of hardcoding provider names. Only
    // providers the viewer may use are listed.
    const providers = listProviders(isAdmin);
    // Surface the configured DEFAULT_MODEL, normalized to the correct provider
    // prefix, so the UI can preselect it. When it belongs to an admin-only
    // provider, fall back to the first model this viewer can actually use.
    const configuredDefault = normalizeDefaultModel(getAppSettings().models.default);
    const defaultModel = isModelAllowedForViewer(configuredDefault, isAdmin)
      ? configuredDefault
      : models[0]?.id ?? "";
    return NextResponse.json({ models, providers, defaultModel, cachedAt: getCatalogCachedAt() });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to load models.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
