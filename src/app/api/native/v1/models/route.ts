import type {
  NativeModelInfo,
  NativeModelsResponse,
  NativeProviderMeta,
} from "@native-protocol";
import { getAppSettings, reloadAppSettings } from "@/lib/app-settings";
import {
  fetchAllModels,
  getCatalogCachedAt,
  isModelAllowedForViewer,
  listProviders,
  normalizeDefaultModel,
  reloadProviders,
} from "@/lib/providers";

import { nativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";

export const dynamic = "force-dynamic";

/** GET /api/native/v1/models — allowlisted model catalog for the desktop picker. */
export async function GET(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;

  try {
    await reloadAppSettings();
    await reloadProviders();
    const viewerIsAdmin = guard.ctx.isAdmin;
    const { searchParams } = new URL(request.url);
    const search = searchParams.get("search") ?? "";

    const catalog = await fetchAllModels(search, { isAdmin: viewerIsAdmin });
    const models: NativeModelInfo[] = catalog.map((model) => ({
      id: model.id,
      displayName: model.displayName ?? model.name ?? model.id,
      ...(model.provider ? { provider: model.provider } : {}),
      ...(model.source ? { source: model.source } : {}),
      ...(model.contextLength !== undefined ? { contextLength: model.contextLength } : {}),
      ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
      ...(model.maxImages !== undefined ? { maxImages: model.maxImages } : {}),
      ...(model.wireFormat ? { wireFormat: model.wireFormat } : {}),
      ...(model.inputPricePerMillion !== undefined
        ? { inputPricePerMillion: model.inputPricePerMillion }
        : {}),
      ...(model.outputPricePerMillion !== undefined
        ? { outputPricePerMillion: model.outputPricePerMillion }
        : {}),
      ...(model.cachedInputPricePerMillion !== undefined
        ? { cachedInputPricePerMillion: model.cachedInputPricePerMillion }
        : {}),
      ...(model.pricingTbd !== undefined ? { pricingTbd: model.pricingTbd } : {}),
      ...(model.deprecated !== undefined ? { deprecated: model.deprecated } : {}),
      ...(model.description !== undefined ? { description: model.description } : {}),
      capabilities: {
        vision: Boolean(model.supportsVision),
        tools: Boolean(model.supportsTools),
        jsonMode: Boolean(model.supportsJsonMode),
        reasoning: Boolean(model.supportsReasoning),
        reasoningEffort: Boolean(model.supportsReasoningEffort),
        streaming: model.supportsStreaming !== false,
        parallelTools: Boolean(model.supportsParallelTools),
      },
    }));

    const providers: NativeProviderMeta[] = listProviders(viewerIsAdmin).map((provider) => ({
      id: provider.id,
      displayName: provider.displayName,
      isDefault: provider.isDefault,
    }));

    const configuredDefault = normalizeDefaultModel(getAppSettings().models.default);
    const defaultModel = isModelAllowedForViewer(configuredDefault, viewerIsAdmin)
      ? configuredDefault
      : models[0]?.id ?? "";

    const body: NativeModelsResponse = {
      models,
      providers,
      defaultModel,
      cachedAt: getCatalogCachedAt() || null,
    };
    return nativeJson(body, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-models");
  }
}
