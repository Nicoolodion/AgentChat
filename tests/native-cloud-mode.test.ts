import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@/lib/chat-types";
import { encodeUserAttachmentsPayload } from "@/lib/chat-types";
import { normalizeNativeAgentEvent, toNativeTranscriptMessage } from "@/lib/native/cloud-mode";

const assistantMessage: ChatMessage = {
  id: "m-a",
  role: "assistant",
  content: "first part second part",
  reasoning: "thinking",
  reasoningSegments: [{ text: "thinking", beforeToolIndex: 0 }],
  contentSegments: [
    { text: "first part ", beforeToolIndex: 0 },
    { text: "second part", beforeToolIndex: 1 },
  ],
  toolCalls: [
    {
      toolCallId: "tc-1",
      toolName: "web_fetch",
      status: "success",
      arguments: { url: "https://example.com" },
      output: "ok",
      durationMs: 42,
    },
  ],
  usagePromptTokens: 10,
  usageCompletionTokens: 5,
  usageTotalTokens: 15,
  providerModel: "model-x",
  createdAt: "2026-12-26T12:00:00.000Z",
};

describe("native cloud-mode mappers", () => {
  it("preserves ordered segments, tool calls and attachments in transcript JSON", () => {
    const toolPayload = encodeUserAttachmentsPayload([
      { id: "att1", fileName: "photo.png", mimeType: "image/png", size: 1234, kind: "image" },
    ]);
    const mapped = toNativeTranscriptMessage({ ...assistantMessage, toolPayload });
    expect(mapped.contentSegments).toEqual(assistantMessage.contentSegments);
    expect(mapped.reasoningSegments).toEqual(assistantMessage.reasoningSegments);
    expect(mapped.toolCalls).toEqual([
      {
        toolCallId: "tc-1",
        toolName: "web_fetch",
        status: "success",
        arguments: { url: "https://example.com" },
        output: "ok",
        durationMs: 42,
        execution: "cloud",
      },
    ]);
    expect(mapped.attachments).toEqual([
      { id: "att1", fileName: "photo.png", mimeType: "image/png", size: 1234, kind: "image" },
    ]);
    expect(mapped.usage).toMatchObject({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
  });

  it("does not drop assistantMessage/usage/finishReason/zdrFallback from done events", () => {
    const event = normalizeNativeAgentEvent(
      "done",
      {
        session: {
          id: "s1",
          chatId: "c1",
          userId: "u1",
          status: "idle",
          workspacePath: "/host/secret/workspace",
          createdAt: new Date("2026-12-26T12:00:00Z"),
          updatedAt: new Date("2026-12-26T12:00:01Z"),
        },
        artifacts: [],
        meta: { totalToolCalls: 1, totalDurationMs: 42 },
        assistantMessage,
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        finishReason: "stop",
        zdrFallback: true,
      },
      "c1",
    );
    expect(event.type).toBe("done");
    if (event.type !== "done") return;
    expect(event.data.assistantMessage?.id).toBe("m-a");
    expect(event.data.assistantMessage?.contentSegments).toHaveLength(2);
    expect(event.data.assistantMessage?.toolCalls?.[0]?.status).toBe("success");
    expect(event.data.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
    expect(event.data.finishReason).toBe("stop");
    expect(event.data.zdrFallback).toBe(true);
    expect(event.data.session).toBeTruthy();
    expect((event.data.session as { workspacePath?: string }).workspacePath).toBe("");
  });

  it("passes title events through with the title payload", () => {
    const event = normalizeNativeAgentEvent("title", { title: "Refactored the gateway" }, "c1");
    expect(event).toEqual({ type: "title", data: { title: "Refactored the gateway" } });
  });
});
