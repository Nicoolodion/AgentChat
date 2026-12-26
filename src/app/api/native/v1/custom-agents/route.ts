import { z } from "zod";

import { AGENT_MODES } from "@/lib/chat-types";
import {
  createCustomAgentForUser,
  listCustomAgentsForUser,
} from "@/lib/custom-agents";
import { isModelAllowedForViewer, normalizeDefaultModel } from "@/lib/providers";
import { nativeError, nativeJson, readNativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const agentSchema = z
  .object({
    name: z.string().min(1).max(80),
    description: z.string().max(500).optional().nullable(),
    systemPrompt: z.string().max(20_000).default(""),
    model: z.string().min(1).max(200),
    agentMode: z.enum(AGENT_MODES).default("undefined"),
    defaultAttachmentIds: z.array(z.string().min(1).max(120)).max(50).default([]),
  })
  .strict();

/** GET /api/native/v1/custom-agents — user presets. */
export async function GET(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const agents = await listCustomAgentsForUser(guard.ctx.auth.userId);
    return nativeJson({ agents }, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-custom-agents");
  }
}

/** POST /api/native/v1/custom-agents — create a preset (adminOnly model checked). */
export async function POST(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const parsed = agentSchema.safeParse(await readNativeJson(request, 64 * 1024));
    if (!parsed.success) {
      return nativeError("invalid_request", parsed.error.issues[0]?.message ?? "Invalid agent payload.", 400);
    }
    if (parsed.data.agentMode === "character" && !guard.ctx.isAdmin) {
      return nativeError("not_found", "Not found.", 404);
    }
    const normalizedModel = normalizeDefaultModel(parsed.data.model);
    if (!isModelAllowedForViewer(normalizedModel, guard.ctx.isAdmin)) {
      return nativeError("model_not_allowed", "This model is not available to your account.", 403);
    }
    const agent = await createCustomAgentForUser(guard.ctx.auth.userId, {
      name: parsed.data.name,
      description: parsed.data.description ?? null,
      systemPrompt: parsed.data.systemPrompt,
      model: normalizedModel,
      agentMode: parsed.data.agentMode,
      defaultAttachmentIds: parsed.data.defaultAttachmentIds,
    });
    return nativeJson({ agent }, 201);
  } catch (error) {
    return toNativeErrorResponse(error, "native-custom-agents-create");
  }
}
