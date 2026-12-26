import { NextResponse } from "next/server";
import { z } from "zod";

import { logAdminAction, requireAdminApi } from "@/lib/admin";
import { listProvidersForAdmin } from "@/lib/admin-providers";
import { requireCsrfHeader } from "@/lib/csrf";
import { jsonError } from "@/lib/http";
import {
  readProviderConfigFile,
  saveProviderConfigFile,
  validateProviderEntries,
  providersConfigPath,
} from "@/lib/providers";

const providerInputSchema = z.object({
  id: z.string().min(1).max(64),
  /** Previous id, sent when the admin renamed the provider so its stored key survives. */
  originalId: z.string().max(64).optional(),
  displayName: z.string().max(80).optional(),
  baseUrl: z.string().min(1).max(500),
  prefix: z.string().max(64).optional(),
  type: z.string().max(32).optional(),
  format: z.enum(["openai", "anthropic"]).optional(),
  modelFormats: z.record(z.string(), z.enum(["openai", "anthropic"])).optional(),
  apiKeyEnv: z.string().max(80).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().optional(),
  adminOnly: z.boolean().optional(),
  // undefined = keep the stored key, null = clear it, string = replace it.
  apiKey: z.string().max(500).nullable().optional(),
});

const putSchema = z.object({
  providers: z.array(providerInputSchema).max(50),
});

/** GET /api/admin/providers — provider list with API keys masked. */
export async function GET(request: Request) {
  const guard = await requireAdminApi(request);
  if (!guard.ok) return guard.response;

  const providers = await listProvidersForAdmin();
  return NextResponse.json({ providers, path: providersConfigPath() });
}

/** PUT /api/admin/providers — replace data/providers.json. */
export async function PUT(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const guard = await requireAdminApi(request);
  if (!guard.ok) return guard.response;

  const parsed = putSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return jsonError(issue?.message ?? "Invalid providers payload.", 400);
  }

  const existing = await readProviderConfigFile();
  const existingById = new Map(existing.map((entry) => [entry.id, entry]));

  const candidates = parsed.data.providers.map((entry) => {
    const headers = Object.fromEntries(
      Object.entries(entry.headers ?? {}).filter(([key, value]) => key.trim() && value.trim()),
    );
    return {
      id: entry.id.trim(),
      displayName: entry.displayName?.trim() || entry.id.trim(),
      baseUrl: entry.baseUrl.trim(),
      prefix: entry.prefix?.trim() || undefined,
      type: entry.type?.trim() || undefined,
      format: entry.format ?? "openai",
      modelFormats: entry.modelFormats,
      apiKeyEnv: entry.apiKeyEnv?.trim() || undefined,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      enabled: entry.enabled === false ? false : undefined,
      adminOnly: entry.adminOnly === true ? true : undefined,
      apiKey:
        entry.apiKey === undefined
          ? existingById.get((entry.originalId ?? "").trim() || entry.id.trim())?.apiKey ?? ""
          : entry.apiKey === null
            ? ""
            : entry.apiKey.trim(),
    };
  });

  const validation = validateProviderEntries(candidates);
  if (!validation.ok) return jsonError(validation.error, 400);

  await saveProviderConfigFile(validation.entries);
  logAdminAction("Providers updated", {
    username: guard.auth.username,
    providers: validation.entries.map((entry) => entry.id),
  });

  const providers = await listProvidersForAdmin();
  return NextResponse.json({ ok: true, providers, path: providersConfigPath() });
}
