/**
 * Persona CRUD for the admin dashboard.
 *   GET  /api/matrix/personas           — list all personas
 *   POST /api/matrix/personas           — create + immediate first run
 *   DELETE /api/matrix/personas/[id]    — delete a persona
 * Cookie-authed + CSRF on mutations.
 */
import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { isConfigured } from "@/lib/matrix/client";
import { createPersona, listPersonas } from "@/lib/matrix/personas";

export async function GET(request: Request) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const personas = await listPersonas(auth.userId);
  return NextResponse.json({ personas });
}

const createSchema = z.object({
  name: z.string().min(1).max(80),
  personality: z.string().max(50_000).optional(),
  model: z.string().max(150).optional(),
});

export async function POST(request: Request) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;
  if (!isConfigured()) return NextResponse.json({ error: "Matrix not configured" }, { status: 503 });

  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid body", issues: parsed.error.issues }, { status: 400 });

  try {
    const persona = await createPersona({
      name: parsed.data.name,
      personality: parsed.data.personality ?? "",
      model: parsed.data.model,
      userId: auth.userId,
    });
    // Trigger the first run ("Introduce yourself") asynchronously so the
    // HTTP response returns immediately. The run posts to the Matrix room
    // and persists the message in the chat — visible on the next poll.
    void triggerFirstRun(persona).catch((err) => {
      console.error(`[Persona] First run failed for ${persona.name}:`, err);
    });
    return NextResponse.json({ persona }, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

async function triggerFirstRun(persona: import("@/lib/matrix/personas").Persona): Promise<void> {
  const { runPersonaMessage } = await import("@/lib/matrix/persona-run");
  await runPersonaMessage(persona, "Introduce yourself to the operator. Be yourself — let your personality shine through. Keep it concise but memorable.");
}
