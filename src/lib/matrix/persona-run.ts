/**
 * Persona run engine — shared by the chat API and the first-run trigger.
 *
 * Calls runAgentExecution with persona-specific instructions + memory tools.
 * Posts results to the Matrix room (if configured) and persists to the Chat.
 */
import { env } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import { isAdminUsername } from "@/lib/admin";
import { effectiveMatrixModel, reloadAppSettings } from "@/lib/app-settings";
import { normalizeDefaultModel } from "@/lib/providers";
import {
  appendMessageToChat,
  getConversationForModel,
} from "@/lib/chat-store";
import { runAgentExecution } from "@/lib/agent/orchestrator";
import { claimAgentSessionForRun, agentSignals } from "@/lib/agent/runner-store";

import { resolveOwner } from "./modes";
import { buildPersonaInstructions } from "./personas";
import { PERSONA_TOOL_SCHEMAS, PERSONA_TOOL_PROMPT } from "./persona-memory";
import { sendText, sendNotice } from "./client";
import type { Persona } from "./personas";
import { logAction } from "./memory";

export type PersonaRunResult = {
  content: string;
  reasoning?: string;
  error?: string;
};

/** Estimate whether a task will take long (heuristic: mentions tool use, search, etc). */
function looksLong(message: string): boolean {
  const m = message.toLowerCase();
  return /search|research|analyze|generate|create|build|download|fetch|convert|write a|make a|find|compare|summarize/.test(m);
}

/**
 * Run a message through a persona: inject personality + memory tools, call the
 * orchestrator, persist the result, and optionally post to Matrix.
 */
export async function runPersonaMessage(
  persona: Persona,
  message: string,
  opts: { postToMatrix?: boolean; skipPersistence?: boolean } = {},
): Promise<PersonaRunResult> {
  const owner = await resolveOwner();
  await reloadAppSettings();
  const model = normalizeDefaultModel(persona.model || effectiveMatrixModel());
  const customAgentInstructions = await buildPersonaInstructions(persona);

  const claim = await claimAgentSessionForRun(persona.agentSessionId);
  if (!claim.claimed) {
    return { content: "(busy — another run in progress)", error: "busy" };
  }

  // History BEFORE persisting the new user message (the orchestrator appends the
  // new turn itself), and release the claim if setup fails.
  let priorConversation: Awaited<ReturnType<typeof getConversationForModel>>;
  try {
    priorConversation = await getConversationForModel({
      userId: owner.userId,
      chatId: persona.chatId,
      userKey: owner.userKey,
      maxMessages: 30,
    });
    // Persist user message (skip for synthetic first-run messages).
    if (!opts.skipPersistence) {
      await appendMessageToChat({
        chatId: persona.chatId,
        role: "user",
        content: message,
        userKey: owner.userKey,
      });
    }
  } catch (setupErr) {
    await prisma.agentSession
      .update({ where: { id: persona.agentSessionId }, data: { status: "idle" } })
      .catch(() => undefined);
    throw setupErr;
  }

  // For long-looking tasks, send an "I'm on it" notice to the Matrix room so
  // the operator isn't left waiting with no feedback.
  const isFirstRun = opts.skipPersistence === true;
  if (!isFirstRun && opts.postToMatrix !== false && persona.roomId && env.MATRIX_HOMESERVER_URL && looksLong(message)) {
    await sendNotice(persona.roomId, `On it — working on: "${message.slice(0, 100)}"`).catch(() => undefined);
  }

  const ac = new AbortController();
  agentSignals.set(persona.agentSessionId, ac);

  try {
    const completion = await runAgentExecution({
      sessionId: persona.agentSessionId,
      providerSessionId: persona.chatId,
      userMessage: message,
      priorConversation,
      model,
      viewerIsAdmin: isAdminUsername(owner.username),
      sendEvent: () => undefined,
      signal: ac.signal,
      customAgentInstructions,
      extraToolSchemas: PERSONA_TOOL_SCHEMAS,
      extraPromptSection: PERSONA_TOOL_PROMPT,
      // Persona runs are Matrix transport runs — they may message rooms and
      // manage the bot's scheduled tasks. No other entrypoint opts in.
      matrixToolsEnabled: true,
    });

    await appendMessageToChat({
      chatId: persona.chatId,
      role: "assistant",
      content: completion.content,
      reasoning: completion.reasoning,
      userKey: owner.userKey,
      usagePromptTokens: completion.usagePromptTokens,
      usageCompletionTokens: completion.usageCompletionTokens,
      usageTotalTokens: completion.usageTotalTokens,
      usageCachedTokens: completion.usageCachedTokens,
      energyJoules: completion.energyJoules,
      energyKwh: completion.energyKwh,
      energyDurationSeconds: completion.energyDurationSeconds,
      providerModel: completion.providerModel,
      ttftMs: completion.ttftMs,
      avgTokensPerSecond: completion.avgTokensPerSecond,
    });

    if (opts.postToMatrix !== false && persona.roomId && env.MATRIX_HOMESERVER_URL) {
      await sendText(persona.roomId, completion.content || "(no response)").catch((e: unknown) => {
        console.error(`[Persona Run] Matrix sendText failed for ${persona.name}:`, e);
      });
    }

    await logAction(`persona-run: ${persona.name} run completed (${completion.toolCallsCount} tool calls, ${completion.usageTotalTokens ?? 0} tokens)`).catch(() => undefined);
    return { content: completion.content, reasoning: completion.reasoning };
  } catch (err) {
    const msg = (err as Error)?.name === "AbortError" ? "Stopped." : (err as Error)?.message ?? "Agent run failed";
    await appendMessageToChat({ chatId: persona.chatId, role: "assistant", content: msg, userKey: owner.userKey });
    await logAction(`persona-run: ${persona.name} run failed: ${msg}`).catch(() => undefined);
    return { content: msg, error: msg };
  } finally {
    agentSignals.delete(persona.agentSessionId);
  }
}
