/** GET /api/matrix/personas/[id]/session — load the persona's chat + messages. */
import { NextResponse } from "next/server";

import { resolveAuthContext } from "@/lib/auth";
import { getPersona, readPersonaPersonality } from "@/lib/matrix/personas";
import { getChatDetailForUser } from "@/lib/chat-store";
import { resolveOwner } from "@/lib/matrix/modes";
import { prisma } from "@/lib/prisma";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const persona = await getPersona(auth.userId, id);
  if (!persona) return NextResponse.json({ error: "Persona not found" }, { status: 404 });

  const owner = await resolveOwner();
  const chat = await getChatDetailForUser(owner.userId, persona.chatId, owner.userKey);
  const personality = await readPersonaPersonality(persona.normalized);
  const session = await prisma.agentSession.findUnique({
    where: { id: persona.agentSessionId },
    select: { id: true, status: true },
  });

  return NextResponse.json({
    persona,
    chat,
    personality,
    sessionStatus: session?.status ?? "unknown",
  });
}
