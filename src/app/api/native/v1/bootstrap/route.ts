import type { NativeBootstrapResponse, NativeUserSummary } from "@native-protocol";
import { NATIVE_PROTOCOL_VERSION, NativeApiError } from "@native-protocol";
import { getAppSettings, getNativeSettings, reloadAppSettings } from "@/lib/app-settings";
import { env } from "@/lib/env";
import {
  isModelAllowedForViewer,
  normalizeDefaultModel,
  reloadProviders,
} from "@/lib/providers";
import { APP_VERSION } from "@/lib/version";

import { requireNativeRequest, nativeJson, toNativeErrorResponse } from "@/lib/native/http";
import {
  computeNativeCapabilities,
  isAppVersionTooOld,
  protocolVersionForClient,
} from "@/lib/native/settings";

export const dynamic = "force-dynamic";

/** GET /api/native/v1/bootstrap — auth + policy + capabilities snapshot. */
export async function GET(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;

  try {
    await reloadAppSettings();
    await reloadProviders();
    const settings = getNativeSettings();
    const appSettings = getAppSettings();

    if (isAppVersionTooOld(guard.ctx.device.appVersion, settings.minAppVersion)) {
      throw new NativeApiError(
        "version_too_old",
        `This desktop app version (${guard.ctx.device.appVersion}) is below the minimum supported version (${settings.minAppVersion}). Please update.`,
        403,
        { details: { minAppVersion: settings.minAppVersion, updateEndpoint: settings.updateEndpoint } },
      );
    }

    const configuredDefault = normalizeDefaultModel(appSettings.models.default);
    const viewerIsAdmin = guard.ctx.isAdmin;
    const defaultModel = isModelAllowedForViewer(configuredDefault, viewerIsAdmin)
      ? configuredDefault
      : "";
    const titleModel = normalizeDefaultModel(appSettings.models.title);
    const taskTitleModel = normalizeDefaultModel(
      appSettings.models.taskTitle || appSettings.models.title,
    );

    const user: NativeUserSummary = {
      id: guard.ctx.auth.userId,
      username: guard.ctx.auth.username,
      isAdmin: viewerIsAdmin,
    };

    const body: NativeBootstrapResponse = {
      protocolVersion: protocolVersionForClient(settings),
      serverVersion: APP_VERSION,
      minAppVersion: settings.minAppVersion,
      updateEndpoint: settings.updateEndpoint,
      user,
      native: {
        enabled: settings.enabled,
        allowedModes: settings.allowedModes,
        limits: {
          inference: settings.inference,
          cloudTools: settings.cloudTools,
          cloudTasks: settings.cloudTasks,
          handoff: settings.handoff,
        },
      },
      policy: settings.desktopPolicy,
      capabilities: computeNativeCapabilities(settings, {
        authRequired: env.AUTH_REQUIRED,
      }),
      defaultModel,
      titleModel: isModelAllowedForViewer(titleModel, viewerIsAdmin) ? titleModel : "",
      defaultCloudTaskModel: isModelAllowedForViewer(taskTitleModel, viewerIsAdmin)
        ? taskTitleModel
        : defaultModel,
    };

    return nativeJson(body, 200, {
      headers: {
        "X-AgentChat-Protocol-Version": String(NATIVE_PROTOCOL_VERSION),
        "X-AgentChat-Device-Id": guard.ctx.device.id,
      },
    });
  } catch (error) {
    return toNativeErrorResponse(error, "native-bootstrap");
  }
}
