import { NextResponse } from "next/server";
import { z } from "zod";

import { createChatForUser, listChatsForUser } from "@/lib/chat-store";
import { getAppSettings, reloadAppSettings } from "@/lib/app-settings";
import { resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { normalizeDefaultModel } from "@/lib/providers";

const createSchema = z.object({
  model: z.string().min(1).max(150).regex(/^[a-zA-Z0-9/._:-]+$/).optional(),
  webSearchEnabled: z.boolean().optional(),
  title: z.string().max(120).optional(),
  customAgentId: z.string().min(1).max(64).nullable().optional(),
});

export async function GET(request: Request) {
  const auth = await resolveAuthContext(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  const limitParam = url.searchParams.get("limit");
  const parsedLimit = limitParam === null ? undefined : Number(limitParam);

  // `{ chats, hasMore, nextCursor }` — the `chats` field is retained so
  // existing clients keep working while the sidebar adds cursor paging.
  const result = await listChatsForUser(auth.userId, auth.userKey, {
    limit:
      parsedLimit !== undefined && Number.isFinite(parsedLimit)
        ? parsedLimit
        : undefined,
    cursor: url.searchParams.get("cursor") ?? undefined,
  });
  return NextResponse.json(result);
}

export async function POST(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const auth = await resolveAuthContext(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid chat payload." }, { status: 400 });
  }

  await reloadAppSettings();
  const chat = await createChatForUser({
    userId: auth.userId,
    userKey: auth.userKey,
    // Normalize whichever model the client picked (or the configured default)
    // so a bare Neuralwatt default name routes to the Neuralwatt provider.
    model: normalizeDefaultModel(parsed.data.model ?? getAppSettings().models.default),
    webSearchEnabled: parsed.data.webSearchEnabled ?? false,
    title: parsed.data.title,
    customAgentId: parsed.data.customAgentId ?? null,
  });

  return NextResponse.json({ chat }, { status: 201 });
}
