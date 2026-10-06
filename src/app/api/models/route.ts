import { NextResponse } from "next/server";

import { getAppSettings, reloadAppSettings } from "@/lib/app-settings";
import { fetchAllModels, getCatalogCachedAt, listProviders, normalizeDefaultModel } from "@/lib/providers";
import { resolveAuthContext } from "@/lib/auth";

export async function GET(request: Request) {
  const auth = await resolveAuthContext(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const search = searchParams.get("search") ?? "";

    await reloadAppSettings();
    const models = await fetchAllModels(search);
    // Picker section metadata (id, label, default flag) in config order — the
    // UI groups models by these instead of hardcoding provider names.
    const providers = listProviders();
    // Surface the configured DEFAULT_MODEL, normalized to the correct provider
    // prefix, so the UI can preselect it instead of blindly taking the first
    // entry.
    return NextResponse.json({ models, providers, defaultModel: normalizeDefaultModel(getAppSettings().models.default), cachedAt: getCatalogCachedAt() });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to load models.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
