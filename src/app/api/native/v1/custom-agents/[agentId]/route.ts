import { z } from "zod";

import { AGENT_MODES } from "@/lib/chat-types";
import {
  deleteCustomAgentForUser,
  getCustomAgentForUser,
  updateCustomAgentForUser,
} from "@/lib/custom-agents";
import { isModelAllowedForViewer, normalizeDefaultModel } from "@/lib/providers";
import { nativeError, nativeJson, readNativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const updateSchema = z
  .object({
    name: z.string().min(1).max(80).optional(),
    description: z.string().max(500).optional().nullable(),
    systemPrompt: z.string().max(20_000).optional(),
    model: z.string().min(1).max(200).optional(),
    agentMode: z.enum(AGENT_MODES).optional(),
    defaultAttachmentIds: z.array(z.string().min(1).max(120)).max(50).optional(),
  })
  .strict();

/** GET /api/native/v1/custom-agents/:agentId */
export async function GET(
  request: Request,
  context: { params: Promise<{ agentId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { agentId } = await context.params;
    const agent = await getCustomAgentForUser(guard.ctx.auth.userId, agentId);
    if (!agent) return nativeError("not_found", "Custom agent not found.", 404);
    if (agent.agentMode === "character" && !guard.ctx.isAdmin) {
      return nativeError("not_found", "Not found.", 404);
    }
    return nativeJson({ agent }, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-custom-agent");
  }
}

/** PATCH /api/native/v1/custom-agents/:agentId */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ agentId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { agentId } = await context.params;
    const existing = await getCustomAgentForUser(guard.ctx.auth.userId, agentId);
    if (!existing) return nativeError("not_found", "Custom agent not found.", 404);
    if (existing.agentMode === "character" && !guard.ctx.isAdmin) {
      return nativeError("not_found", "Not found.", 404);
    }
    const parsed = updateSchema.safeParse(await readNativeJson(request, 64 * 1024));
    if (!parsed.success) {
      return nativeError("invalid_request", parsed.error.issues[0]?.message ?? "Invalid agent payload.", 400);
    }
    if (parsed.data.agentMode === "character" && !guard.ctx.isAdmin) {
      return nativeError("not_found", "Not found.", 404);
    }
    if (parsed.data.model) {
      const normalized = normalizeDefaultModel(parsed.data.model);
      if (!isModelAllowedForViewer(normalized, guard.ctx.isAdmin)) {
        return nativeError("model_not_allowed", "This model is not available to your account.", 403);
      }
    }
    const agent = await updateCustomAgentForUser(guard.ctx.auth.userId, agentId, {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
      ...(parsed.data.systemPrompt !== undefined ? { systemPrompt: parsed.data.systemPrompt } : {}),
      ...(parsed.data.model !== undefined ? { model: normalizeDefaultModel(parsed.data.model) } : {}),
      ...(parsed.data.agentMode !== undefined ? { agentMode: parsed.data.agentMode } : {}),
      ...(parsed.data.defaultAttachmentIds !== undefined
        ? { defaultAttachmentIds: parsed.data.defaultAttachmentIds }
        : {}),
    });
    if (!agent) return nativeError("not_found", "Custom agent not found.", 404);
    return nativeJson({ agent }, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-custom-agent-update");
  }
}

/** DELETE /api/native/v1/custom-agents/:agentId */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ agentId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { agentId } = await context.params;
    const existing = await getCustomAgentForUser(guard.ctx.auth.userId, agentId);
    if (!existing) return nativeError("not_found", "Custom agent not found.", 404);
    await deleteCustomAgentForUser(guard.ctx.auth.userId, agentId);
    return nativeJson({ ok: true }, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-custom-agent-delete");
  }
}
