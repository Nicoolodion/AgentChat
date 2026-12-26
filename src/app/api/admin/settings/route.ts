import { NextResponse } from "next/server";
import { z } from "zod";

import { NATIVE_PROTOCOL_VERSION } from "@native-protocol";
import { logAdminAction, requireAdminApi } from "@/lib/admin";
import { listProvidersForAdmin } from "@/lib/admin-providers";
import {
  getAppSettings,
  getNativeSettings,
  reloadAppSettings,
  saveAppSettings,
} from "@/lib/app-settings";
import { requireCsrfHeader } from "@/lib/csrf";
import { env } from "@/lib/env";
import { jsonError } from "@/lib/http";
import { mailInboundEnabled, mailOutboundReady, ntfyReady } from "@/lib/feature-flags";
import { APP_VERSION } from "@/lib/version";
import { getNativeUsageOverview, listNativeDevicesForAdmin } from "@/lib/native/admin-usage";
import { nativeSettingsUpdateSchema } from "@/lib/native/settings";

const modelSchema = z.object({
  default: z.string().min(1, "A default model is required.").max(200),
  title: z.string().min(1, "A title model is required.").max(200),
  taskTitle: z.string().max(200),
  agentVision: z.string().max(200),
  agentVisionFallback: z.string().max(200),
  matrix: z.string().max(200),
});

const attachmentsSchema = z.object({
  maxTotalChars: z
    .number()
    .int()
    .min(0, "Attachment text budget cannot be negative.")
    .max(20_000_000, "Attachment text budget is too large.")
    .optional(),
});

const putSchema = z.object({
  registrationEnabled: z.boolean(),
  models: modelSchema,
  attachments: attachmentsSchema.optional(),
  native: nativeSettingsUpdateSchema.optional(),
});

async function buildPayload() {
  await reloadAppSettings();
  const settings = getAppSettings();
  const [nativeUsage, nativeDevices] = await Promise.all([
    getNativeUsageOverview(30).catch(() => null),
    listNativeDevicesForAdmin().catch(() => []),
  ]);
  return {
    registrationEnabled: settings.registrationEnabled,
    models: settings.models,
    attachments: settings.attachments,
    native: getNativeSettings(),
    nativeUsage,
    nativeDevices,
    system: {
      version: APP_VERSION,
      protocolVersion: NATIVE_PROTOCOL_VERSION,
      authRequired: env.AUTH_REQUIRED,
      agentEnabled: env.AGENT_ENABLED,
      mailOutbound: mailOutboundReady(),
      mailInbound: mailInboundEnabled(),
      ntfy: ntfyReady(),
      matrix: Boolean(env.MATRIX_HOMESERVER_URL),
      searxng: Boolean(env.SEARXNG_URL),
      dataDir: env.DATA_DIR,
    },
  };
}

/** GET /api/admin/settings — models, registration toggle, native policy, and system status. */
export async function GET(request: Request) {
  const guard = await requireAdminApi(request);
  if (!guard.ok) return guard.response;

  const [payload, providers] = await Promise.all([buildPayload(), listProvidersForAdmin()]);
  return NextResponse.json({ ...payload, providers });
}

/** PUT /api/admin/settings — update models + registration toggle + native desktop policy. */
export async function PUT(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const guard = await requireAdminApi(request);
  if (!guard.ok) return guard.response;

  const parsed = putSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return jsonError(
      issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid settings payload.",
      400,
    );
  }

  if (parsed.data.native && parsed.data.native.protocolMin > NATIVE_PROTOCOL_VERSION) {
    return jsonError(
      `protocolMin cannot exceed the server protocol version (${NATIVE_PROTOCOL_VERSION}).`,
      400,
    );
  }

  await reloadAppSettings();
  const current = getAppSettings();

  const next = {
    registrationEnabled: parsed.data.registrationEnabled,
    models: {
      default: parsed.data.models.default.trim(),
      title: parsed.data.models.title.trim(),
      taskTitle: parsed.data.models.taskTitle.trim(),
      agentVision: parsed.data.models.agentVision.trim(),
      agentVisionFallback: parsed.data.models.agentVisionFallback.trim(),
      matrix: parsed.data.models.matrix.trim(),
    },
    attachments: {
      maxTotalChars:
        parsed.data.attachments?.maxTotalChars ?? current.attachments.maxTotalChars,
    },
    native: parsed.data.native ?? current.native,
  };

  await saveAppSettings(next);
  logAdminAction("Settings updated", {
    username: guard.auth.username,
    registrationEnabled: next.registrationEnabled,
    defaultModel: next.models.default,
    attachmentMaxTotalChars: next.attachments.maxTotalChars,
    nativeEnabled: next.native.enabled,
    nativeMinAppVersion: next.native.minAppVersion,
  });

  return NextResponse.json(await buildPayload());
}
