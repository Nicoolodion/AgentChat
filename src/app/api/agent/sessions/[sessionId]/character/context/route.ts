import { NextResponse } from "next/server";

import { resolveAuthContext } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { buildCharacterInstructions } from "@/lib/agent/character-prompt";
import {
  buildCharacterPromptSection,
  estimateTokens,
} from "@/lib/character/card";
import {
  isValidCharacterPath,
  loadSelectedCharacter,
} from "@/lib/character/store";
import { getCustomAgentForUser } from "@/lib/custom-agents";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ sessionId: string }> };

type AuthResult =
  | { ok: true; sessionId: string; chatId: string; userId: string }
  | { ok: false; response: NextResponse };

async function authorize(
  request: Request,
  context: RouteContext
): Promise<AuthResult> {
  const auth = await resolveAuthContext(request);
  if (!auth) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }

  const { sessionId } = await context.params;
  const session = await prisma.agentSession.findUnique({
    where: { id: sessionId },
    select: { id: true, userId: true, chatId: true, chat: { select: { nativeStaging: true } } },
  });
  if (!session || !session.chat || session.chat.nativeStaging) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Session not found" },
        { status: 404 }
      ),
    };
  }
  if (session.userId !== auth.userId) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Access denied" }, { status: 403 }),
    };
  }

  return { ok: true, sessionId, chatId: session.chatId, userId: auth.userId };
}

function json(data: unknown, init?: ResponseInit): NextResponse {
  const response = NextResponse.json(data, init);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

type ContextComponent = {
  id: string;
  label: string;
  text: string;
  chars: number;
  approxTokens: number;
};

function component(id: string, label: string, text: string): ContextComponent {
  return {
    id,
    label,
    text,
    chars: text.length,
    approxTokens: estimateTokens(text),
  };
}

/**
 * GET /api/agent/sessions/:sessionId/character/context?path=output/foo.json
 *
 * Previews what the Character feature contributes to the runtime prompt:
 * custom-agent instructions, the character-builder guidance, and the active
 * card snapshot. The base agent system prompt is appended by the runtime and is
 * intentionally NOT included here.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const authResult = await authorize(request, context);
    if (!authResult.ok) return authResult.response;
    const { sessionId, chatId, userId } = authResult;

    const { searchParams } = new URL(request.url);
    const requestedPath = searchParams.get("path");
    if (requestedPath && !isValidCharacterPath(requestedPath)) {
      return json({ error: "Invalid path" }, { status: 400 });
    }

    const loaded = await loadSelectedCharacter(
      sessionId,
      requestedPath ?? undefined
    );
    if (!loaded) {
      return json(
        { error: "No character card found for this session." },
        { status: 404 }
      );
    }

    // Only expose a custom agent that belongs to the authenticated user.
    let agentSystemPrompt = "";
    const chat = await prisma.chat.findUnique({
      where: { id: chatId },
      select: { userId: true, customAgentId: true },
    });
    if (chat && chat.userId === userId && chat.customAgentId) {
      const agent = await getCustomAgentForUser(userId, chat.customAgentId);
      agentSystemPrompt = agent?.systemPrompt ?? "";
    }

    const components = [
      component("agent", "Custom agent instructions", agentSystemPrompt),
      component(
        "character-guidance",
        "Character builder guidance",
        buildCharacterInstructions()
      ),
      component(
        "card",
        "Active character card JSON",
        buildCharacterPromptSection({
          path: loaded.path,
          text: loaded.text,
          raw: loaded.raw,
          health: loaded.health,
        })
      ),
    ].filter((item) => item.text.trim().length > 0);

    const totalChars = components.reduce((total, item) => total + item.chars, 0);
    const approxTokens = components.reduce(
      (total, item) => total + item.approxTokens,
      0
    );

    return json({
      path: loaded.path,
      name: loaded.card.name,
      spec: loaded.card.spec,
      specVersion: loaded.card.specVersion,
      components,
      totalChars,
      approxTokens,
      preview: components.map((item) => item.text).join("\n\n"),
      health: loaded.health,
      note: "The base agent system prompt is added by the runtime and is not included in this preview.",
    });
  } catch (error) {
    console.error("[Character Context Route Error]", error);
    return json({ error: "Internal server error" }, { status: 500 });
  }
}
