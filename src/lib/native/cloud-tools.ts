/**
 * Native cloud-tool catalog + execution over hidden staging sessions.
 *
 * The catalog is derived from the same `getAgentToolSchemas` used by the web
 * orchestrator (Matrix/character/local-only tools excluded) and every tool is
 * prefixed `cloud_` for Mixed-mode runs. Execution strips the prefix, validates
 * against the allowlist, and runs the shared `executeSandboxTool` against the
 * lazily-created hidden staging workspace, persisting tool calls/artifacts.
 */
import {
  NativeApiError,
  type CloudToolExecuteResponse,
  type CloudToolSchema,
} from "@native-protocol";
import { getAppSettings } from "@/lib/app-settings";
import { prisma } from "@/lib/prisma";
import { sandboxHealthCheck, getOcrStatus, getWhisperStatus } from "@/lib/agent/sandbox";
import { getAgentToolSchemas } from "@/lib/agent/tool-schemas";
import type { AgentSseEvent } from "@/lib/agent/types";
import { executeSandboxTool } from "@/lib/agent/tool-executor";
import { scanForArtifacts } from "@/lib/agent/tool-artifacts";
import { isModelAllowedForViewer, normalizeDefaultModel } from "@/lib/providers";

import type { NativeAuthContext } from "./device-auth";
import { resolveStagingWorkspace } from "./staging";

export const CLOUD_TOOL_PREFIX = "cloud_";

const EXCLUDED_PREFIXES = ["matrix_", "character_", "persona_"];
const LOCAL_ONLY_TOOLS = new Set<string>([]);

export function toCloudToolName(toolName: string): string {
  return toolName.startsWith(CLOUD_TOOL_PREFIX) ? toolName : `${CLOUD_TOOL_PREFIX}${toolName}`;
}

export function stripCloudToolName(name: string): string {
  return name.startsWith(CLOUD_TOOL_PREFIX) ? name.slice(CLOUD_TOOL_PREFIX.length) : name;
}

function isCloudEligible(toolName: string): boolean {
  if (LOCAL_ONLY_TOOLS.has(toolName)) return false;
  return !EXCLUDED_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}

/** Pure allowlist of server-executable tool names (no sandbox probe). */
export function getCloudToolAllowlist(): Set<string> {
  const schemas = getAgentToolSchemas(false, true, false, false);
  const names = new Set<string>();
  for (const schema of schemas) {
    const fn = (schema as { function?: { name?: unknown } }).function;
    const name = fn?.name;
    if (typeof name === "string" && isCloudEligible(name)) names.add(name);
  }
  return names;
}

function categorize(toolName: string): CloudToolSchema["category"] {
  if (
    ["file_read", "file_write", "file_list", "file_delete", "file_move", "file_info", "file_edit", "search_files"].includes(
      toolName,
    )
  ) {
    return "filesystem";
  }
  if (["ipython", "shell", "shell_session", "pip_install"].includes(toolName)) return "code";
  if (
    toolName.startsWith("pdf_") ||
    toolName.startsWith("docx_") ||
    toolName.startsWith("pptx_") ||
    toolName === "xlsx_create" ||
    toolName === "libreoffice_convert" ||
    toolName === "generic_read" ||
    toolName === "chart_create"
  ) {
    return "documents";
  }
  if (["web_search", "web_fetch", "web_download"].includes(toolName)) return "web";
  if (["image_analyze", "ocr_file", "audio_analyze", "video_analyze"].includes(toolName)) return "vision";
  if (toolName === "send_email") return "email";
  return "other";
}

const READ_ONLY_TOOLS = new Set([
  "file_read",
  "file_list",
  "file_info",
  "search_files",
  "generic_read",
  "pdf_check",
  "pptx_check",
  "web_search",
  "web_fetch",
  "image_analyze",
  "ocr_file",
  "audio_analyze",
  "video_analyze",
  "notes_read",
]);

const SIDE_EFFECT_TOOLS = new Set([
  "file_write",
  "file_edit",
  "file_delete",
  "file_move",
  "ipython",
  "shell",
  "shell_session",
  "pip_install",
  "web_download",
  "send_email",
  "docx_create",
  "docx_build",
  "docx_template_fill",
  "xlsx_create",
  "pptx_render",
  "pptx_screenshot",
  "pdf_from_html",
  "chart_create",
  "notes_append",
  "libreoffice_convert",
]);

function adaptDescription(toolName: string, description: string | undefined): string {
  const base = (description ?? `Run the ${toolName} tool in the cloud workspace.`).trim();
  const note =
    "Runs in the SERVER cloud workspace (upload/, output/, temp/ are remote). " +
    "Only files explicitly staged to this workspace are visible here.";
  if (toolName === "send_email") {
    return `${base}\n\n${note} Sends a real email from the server account — requires user approval.`;
  }
  return `${base}\n\n${note}`;
}

/** Full catalog with live OCR/whisper readiness (mirrors the orchestrator probe). */
export async function getCloudToolSchemas(): Promise<CloudToolSchema[]> {
  const healthy = await sandboxHealthCheck().catch(() => false);
  const ocrStatus = healthy ? await getOcrStatus().catch(() => null) : null;
  const whisperStatus = healthy ? await getWhisperStatus().catch(() => null) : null;
  const schemas = getAgentToolSchemas(
    ocrStatus?.active === true,
    whisperStatus?.active === true,
    false,
    false,
  );
  const tools: CloudToolSchema[] = [];
  for (const schema of schemas) {
    const fn = (schema as { function?: { name?: unknown; description?: string; parameters?: unknown } })
      .function;
    if (!fn) continue;
    const toolName = fn.name;
    if (typeof toolName !== "string" || !isCloudEligible(toolName)) continue;
    tools.push({
      name: toCloudToolName(toolName),
      toolName,
      description: adaptDescription(toolName, fn.description),
      parameters: (fn.parameters as Record<string, unknown> | undefined) ?? {
        type: "object",
        properties: {},
      },
      category: categorize(toolName),
      sideEffects: SIDE_EFFECT_TOOLS.has(toolName) || !READ_ONLY_TOOLS.has(toolName),
      readOnly: READ_ONLY_TOOLS.has(toolName),
    });
  }
  return tools;
}

export function resolveCloudToolModel(
  requested: string | undefined,
  viewerIsAdmin: boolean,
): string {
  if (requested && requested.trim()) {
    const normalized = normalizeDefaultModel(requested.trim());
    if (!isModelAllowedForViewer(normalized, viewerIsAdmin)) {
      throw new NativeApiError(
        "model_not_allowed",
        `Model "${normalized}" is not available to your account.`,
        403,
      );
    }
    return normalized;
  }
  const settings = getAppSettings();
  for (const candidate of [settings.models.agentVision, settings.models.default]) {
    const normalized = normalizeDefaultModel(candidate ?? "");
    if (normalized && isModelAllowedForViewer(normalized, viewerIsAdmin)) return normalized;
  }
  return "";
}

export async function executeNativeCloudTool(input: {
  ctx: NativeAuthContext;
  localChatId: string;
  tool: string;
  args: Record<string, unknown>;
  model?: string;
  signal?: AbortSignal;
}): Promise<CloudToolExecuteResponse> {
  const allowlist = getCloudToolAllowlist();
  const toolName = stripCloudToolName(input.tool.trim());
  if (!allowlist.has(toolName)) {
    throw new NativeApiError(
      "tool_not_allowed",
      `Tool "${input.tool}" is not available as a cloud tool.`,
      403,
    );
  }
  if (!input.args || typeof input.args !== "object" || Array.isArray(input.args)) {
    throw new NativeApiError("payload_invalid", "Tool arguments must be a JSON object.", 400);
  }

  const toolModel = resolveCloudToolModel(input.model, input.ctx.isAdmin);
  const staging = await resolveStagingWorkspace({
    userId: input.ctx.auth.userId,
    deviceId: input.ctx.device.id,
    localChatId: input.localChatId,
    userKey: input.ctx.auth.userKey,
  });

  const record = await prisma.agentToolCall.create({
    data: {
      sessionId: staging.sessionId,
      toolName,
      arguments: JSON.stringify(input.args),
      status: "running",
    },
    select: { id: true },
  });

  const events: AgentSseEvent[] = [];
  const sendEvent = (event: AgentSseEvent) => {
    events.push(event);
    if (events.length > 1000) events.splice(0, events.length - 1000);
  };

  const startedAt = Date.now();
  let outcome: Awaited<ReturnType<typeof executeSandboxTool>>;
  try {
    outcome = await executeSandboxTool(
      {
        sessionId: staging.sessionId,
        model: toolModel,
        sendEvent,
        signal: input.signal,
        matrixToolsEnabled: false,
        characterToolsEnabled: false,
        characterPath: null,
        viewerIsAdmin: input.ctx.isAdmin,
        providerSessionId: staging.chatId,
      },
      toolName,
      input.args,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const durationMs = Date.now() - startedAt;
    await prisma.agentToolCall
      .update({
        where: { id: record.id },
        data: {
          status: "error",
          result: JSON.stringify({ ok: false, error: message }),
          error: message,
          durationMs,
          completedAt: new Date(),
        },
      })
      .catch(() => undefined);
    return {
      ok: false,
      error: message,
      durationMs,
      stagingToolCallId: record.id,
    };
  }

  const durationMs = Date.now() - startedAt;
  await prisma.agentToolCall
    .update({
      where: { id: record.id },
      data: {
        status: outcome.ok ? "success" : "error",
        result: JSON.stringify({
          ok: outcome.ok,
          result: outcome.result ?? null,
          error: outcome.error ?? null,
        }),
        error: outcome.error ?? null,
        durationMs,
        completedAt: new Date(),
      },
    })
    .catch(() => undefined);

  if (outcome.ok) {
    await scanForArtifacts(staging.sessionId, toolName, input.args, sendEvent).catch(
      () => undefined,
    );
  }

  const artifacts = events
    .filter(
      (event): event is Extract<AgentSseEvent, { type: "artifact" }> => event.type === "artifact",
    )
    .map((event) => ({
      fileName: event.data.artifact.fileName,
      mimeType: event.data.artifact.mimeType,
      size: event.data.artifact.size,
      path: event.data.artifact.storagePath,
    }));

  return {
    ok: outcome.ok,
    result: outcome.result,
    ...(outcome.error ? { error: outcome.error } : {}),
    ...(outcome.stdout ? { stdout: outcome.stdout } : {}),
    durationMs,
    stagingToolCallId: record.id,
    ...(artifacts.length ? { artifacts } : {}),
  };
}
