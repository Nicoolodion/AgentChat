import type { CloudToolsCatalogResponse } from "@native-protocol";
import { getNativeSettings, reloadAppSettings } from "@/lib/app-settings";

import { getCloudToolSchemas } from "@/lib/native/cloud-tools";
import { nativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/native/v1/cloud/tools — prefixed cloud tool catalog for Mixed mode. */
export async function GET(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;

  try {
    await reloadAppSettings();
    const settings = getNativeSettings();
    const tools = await getCloudToolSchemas();
    const body: CloudToolsCatalogResponse = {
      tools,
      enabled: settings.cloudTools.enabled,
      maxStagedFileBytes: settings.cloudTools.maxStagedFileBytes,
      maxStagedFiles: settings.cloudTools.maxStagedFiles,
      maxWorkspaceBytes: settings.cloudTools.maxWorkspaceBytes,
    };
    return nativeJson(body, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-cloud-tools");
  }
}
