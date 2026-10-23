import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAdminApi } from "@/lib/admin";
import { requireCsrfHeader } from "@/lib/csrf";
import { jsonError } from "@/lib/http";
import { readProviderConfigFile } from "@/lib/providers";

const schema = z.object({
  providerId: z.string().max(64).optional(),
  baseUrl: z.string().min(1).max(500),
  apiKey: z.string().max(500).optional(),
  apiKeyEnv: z.string().max(80).optional(),
  type: z.string().max(32).optional(),
  format: z.enum(["openai", "anthropic"]).optional(),
  headers: z.record(z.string(), z.string()).optional(),
});

/** POST /api/admin/providers/test — probe a provider's /models endpoint. */
export async function POST(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const guard = await requireAdminApi(request);
  if (!guard.ok) return guard.response;

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid test payload.", 400);

  let baseUrl: URL;
  try {
    baseUrl = new URL(parsed.data.baseUrl.trim());
  } catch {
    return jsonError("Base URL is not a valid URL.", 400);
  }
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
    return jsonError("Base URL must use http or https.", 400);
  }

  // Resolve the key: explicitly typed > stored for this provider > env var.
  let apiKey = parsed.data.apiKey?.trim() ?? "";
  if (!apiKey && parsed.data.providerId) {
    const stored = (await readProviderConfigFile()).find((entry) => entry.id === parsed.data.providerId);
    apiKey = stored?.apiKey?.trim() ?? "";
  }
  if (!apiKey && parsed.data.apiKeyEnv) {
    apiKey = (process.env[parsed.data.apiKeyEnv.trim()] ?? "").trim();
  }
  if (!apiKey) {
    return NextResponse.json(
      { ok: false, error: "No API key available for this test — enter one or set the env var." },
      { status: 400 },
    );
  }

  const url =
    `${baseUrl.toString().replace(/\/+$/, "")}/models` +
    (parsed.data.type === "nanogpt" ? "?detailed=true" : "");

  try {
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(parsed.data.format === "anthropic"
          ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
          : {}),
        "Content-Type": "application/json",
        ...(parsed.data.headers ?? {}),
      },
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });

    const text = await response.text();
    if (!response.ok) {
      const detail = text.slice(0, 300).replace(/\s+/g, " ").trim();
      return NextResponse.json({
        ok: false,
        status: response.status,
        error: `Provider answered ${response.status}${detail ? `: ${detail}` : ""}`,
      });
    }

    let rows: Array<{ id?: unknown }> = [];
    try {
      const json = JSON.parse(text) as { data?: unknown };
      rows = Array.isArray(json.data) ? (json.data as Array<{ id?: unknown }>) : [];
    } catch {
      return NextResponse.json({ ok: false, error: "Provider did not return JSON." });
    }

    const sample = rows
      .map((row) => (typeof row?.id === "string" ? row.id : null))
      .filter((id): id is string => Boolean(id))
      .slice(0, 8);

    return NextResponse.json({ ok: true, modelCount: rows.length, sample });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Connection failed.";
    return NextResponse.json({ ok: false, error: message });
  }
}
