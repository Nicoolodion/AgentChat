import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  HANDOFF_DIRECTIONS,
  HANDOFF_STATUSES,
  NATIVE_ERROR_CODES,
  NATIVE_PROTOCOL_VERSION,
  NATIVE_PROTOCOL_HEADER,
  REASONING_EFFORTS,
  RUNTIME_MODES,
  isNativeErrorEnvelope,
  isValidProtocolHeader,
  mergeUsage,
  normalizeTranscriptSegments,
  type CloudTaskSummary,
  type CreateHandoffResponse,
  type HandoffStatus,
  type NativeBootstrapResponse,
  type NativeEvent,
  type NativeInferenceSseEvent,
  type NativeLoginResponse,
  type Transcript,
} from "@native-protocol";

function fixture<T>(name: string): T {
  const raw = readFileSync(join(process.cwd(), "packages/native-protocol/fixtures", name), "utf8");
  return JSON.parse(raw) as T;
}

describe("protocol constants", () => {
  it("locks version 1 and the header name", () => {
    expect(NATIVE_PROTOCOL_VERSION).toBe(1);
    expect(NATIVE_PROTOCOL_HEADER).toBe("x-agentchat-protocol");
    expect(isValidProtocolHeader("1")).toBe(true);
    expect(isValidProtocolHeader(" 1 ")).toBe(true);
    expect(isValidProtocolHeader("2")).toBe(false);
    expect(isValidProtocolHeader(null)).toBe(false);
    expect(isValidProtocolHeader("v1")).toBe(false);
  });

  it("exposes the locked mode/reasoning/status unions", () => {
    expect(RUNTIME_MODES).toEqual(["local", "mixed", "cloud"]);
    expect(REASONING_EFFORTS).toEqual(["low", "medium", "high", "max"]);
    expect(HANDOFF_DIRECTIONS).toEqual(["to_cloud", "to_desktop"]);
    expect(HANDOFF_STATUSES).toContain("completed");
  });
});

describe("golden fixtures", () => {
  it("bootstrap fixture matches the locked shape", () => {
    const bootstrap = fixture<NativeBootstrapResponse>("bootstrap.json");
    expect(bootstrap.protocolVersion).toBe(NATIVE_PROTOCOL_VERSION);
    expect(bootstrap.native.enabled).toBe(true);
    expect(bootstrap.native.allowedModes).toEqual(["local", "mixed", "cloud"]);
    expect(bootstrap.policy.requireComputerUseGrant).toBe(true);
    expect(bootstrap.capabilities.cloudTools).toBe(true);
    expect(bootstrap.user.isAdmin).toBe(true);
    expect(bootstrap.defaultModel.length).toBeGreaterThan(0);
    // Every limit block is present so the desktop can size its UI.
    expect(Object.keys(bootstrap.native.limits).sort()).toEqual([
      "cloudTasks",
      "cloudTools",
      "handoff",
      "inference",
    ]);
  });

  it("login response carries a bearer pair and no userKey", () => {
    const login = fixture<NativeLoginResponse>("login-response.json");
    expect(login.tokens.tokenType).toBe("Bearer");
    expect(login.tokens.accessToken).not.toBe(login.tokens.refreshToken);
    expect(login.device.installId.length).toBeGreaterThanOrEqual(8);
    expect(JSON.stringify(login)).not.toMatch(/userKey/i);
    expect(login.protocolVersion).toBe(NATIVE_PROTOCOL_VERSION);
  });

  it("transcript round-trips segments, tool calls, attachments and usage", () => {
    const transcript = fixture<Transcript>("transcript.json");
    expect(transcript.version).toBe(1);
    expect(transcript.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    const assistant = transcript.messages[1]!;
    expect(assistant.toolCalls).toHaveLength(2);
    expect(assistant.toolCalls![0]!.execution).toBe("cloud");
    expect(assistant.toolCalls![1]!.execution).toBe("local");
    expect(assistant.usage?.totalTokens).toBe(1620);
    expect(normalizeTranscriptSegments(assistant.contentSegments)?.length).toBe(1);
    expect(normalizeTranscriptSegments("not-an-array")).toBeUndefined();
    expect(normalizeTranscriptSegments([{ text: "x" }])).toBeUndefined();
    // Round-trip through JSON keeps identity.
    expect(JSON.parse(JSON.stringify(transcript))).toEqual(transcript);
    expect(transcript.files).toHaveLength(2);
  });

  it("inference stream fixture uses only normalized event types", () => {
    const events = fixture<Array<{ event: string; data: Record<string, unknown> }>>(
      "inference-events.json",
    );
    const allowed = new Set([
      "start",
      "content_delta",
      "reasoning_delta",
      "tool_call_delta",
      "tool_call",
      "usage",
      "finish",
      "error",
    ]);
    for (const ev of events) expect(allowed.has(ev.event)).toBe(true);
    const toolCall = events.find((e) => e.event === "tool_call")!;
    const delta = events.find((e) => e.event === "tool_call_delta")!;
    expect(toolCall.data.name).toBe("file_read");
    expect(delta.data.index).toBe(0);
    // The event type discriminator matches the SSE event name.
    const typed = events.map((e) => ({ type: e.event, data: e.data }) as NativeInferenceSseEvent);
    expect(typed.some((e) => e.type === "usage")).toBe(true);
  });

  it("cloud tools fixture distinguishes read-only and side-effecting tools", () => {
    const catalog = fixture<{ tools: Array<Record<string, unknown>> }>("cloud-tools.json");
    const byName = new Map(catalog.tools.map((t) => [t.name, t]));
    expect(byName.get("cloud_file_read")?.readOnly).toBe(true);
    expect(byName.get("cloud_file_read")?.toolName).toBe("file_read");
    expect(byName.get("cloud_send_email")?.sideEffects).toBe(true);
    for (const tool of catalog.tools) {
      expect(String(tool.name).startsWith("cloud_")).toBe(true);
    }
  });

  it("cloud task completion event is a typed NativeEvent", () => {
    const event = fixture<NativeEvent<"cloud_task.completed">>("cloud-task-event.json");
    expect(event.type).toBe("cloud_task.completed");
    expect(event.payload.task.id).toBe("ctask_fixture");
    expect(event.payload.task.status satisfies CloudTaskSummary["status"]).toBe("done");
    expect(event.payload.artifactCount).toBe(1);
    expect(event.id).toBeGreaterThan(0);
  });

  it("handoff fixture carries direction, manifest and transfer URLs", () => {
    const handoff = fixture<CreateHandoffResponse>("handoff.json");
    expect(handoff.handoff.direction).toBe("to_cloud");
    expect(handoff.handoff.status satisfies HandoffStatus).toBe("uploading");
    expect(handoff.handoff.manifest.files).toHaveLength(1);
    expect(handoff.files.uploadUrl).toContain(handoff.handoff.id);
    expect(handoff.files.commitUrl).toContain("/commit");
  });

  it("error fixture uses a registered code", () => {
    const err = fixture<unknown>("error.json");
    expect(isNativeErrorEnvelope(err)).toBe(true);
    const envelope = err as { error: { code: string } };
    expect((NATIVE_ERROR_CODES as readonly string[]).includes(envelope.error.code)).toBe(true);
    expect(isNativeErrorEnvelope({ error: { code: "bogus", message: "x" } })).toBe(false);
    expect(isNativeErrorEnvelope({ nope: true })).toBe(false);
  });
});

describe("usage merging", () => {
  it("keeps later defined values and ignores undefined patches", () => {
    const merged = mergeUsage(
      { promptTokens: 10, completionTokens: 5, providerModel: "a" },
      { promptTokens: 20, cachedTokens: 3, avgTokensPerSecond: undefined },
    );
    expect(merged).toEqual({
      promptTokens: 20,
      completionTokens: 5,
      cachedTokens: 3,
      providerModel: "a",
    });
  });
});
