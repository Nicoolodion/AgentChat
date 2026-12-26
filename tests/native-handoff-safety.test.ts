import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestDatabase } from "./helpers/test-db";

const testDb = createTestDatabase();
process.env.DATABASE_URL = testDb.url;

const sandboxMock = vi.hoisted(() => ({
  failUpload: false,
}));

vi.mock("@/lib/agent/sandbox", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent/sandbox")>();
  return {
    ...actual,
    sandboxHealthCheck: vi.fn(async () => false),
    sandboxFileStreamUpload: vi.fn(async () => {
      if (sandboxMock.failUpload) throw new actual.SandboxError("upload failed", 502);
      return { sha256: "", size: 0 };
    }),
    sandboxFileStreamDownload: vi.fn(async () => new ReadableStream()),
  };
});

import { NATIVE_PROTOCOL_HEADER, type Transcript } from "@native-protocol";
import { resolveAppSettings, setAppSettingsForTests } from "@/lib/app-settings";
import { registerUser } from "@/lib/auth";
import { getChatDetailForUser } from "@/lib/chat-store";
import { prisma } from "@/lib/prisma";
import { loginNativeDevice, resolveNativeAuth } from "@/lib/native/device-auth";
import {
  commitNativeHandoff,
  createNativeHandoff,
  cancelHandoffContinuationsForChat,
  resumePendingHandoffContinuations,
  runHandoffContinuation,
  uploadNativeHandoffFile,
} from "@/lib/native/handoffs";

const PASSWORD = "correct-horse-battery-staple";

const postNativeStop = (
  await import("@/app/api/native/v1/agent/sessions/[sessionId]/stop/route")
).POST;

function authRequest(token: string): Request {
  return new Request("http://localhost/x", {
    headers: { Authorization: `Bearer ${token}`, [NATIVE_PROTOCOL_HEADER]: "1" },
  });
}

async function login(installId = "install-safety-1") {
  return loginNativeDevice({
    username: "alice",
    password: PASSWORD,
    installId,
    deviceName: "Workstation",
    platform: "linux",
    appVersion: "0.1.0",
  });
}

function makeTranscript(text: string): Transcript {
  return {
    version: 1,
    title: "Handoff chat",
    model: "test/model",
    mode: "local",
    messages: [
      { id: "m1", role: "user", content: text, createdAt: "2026-12-26T12:00:00.000Z" },
      { id: "m2", role: "assistant", content: `Answer: ${text}`, createdAt: "2026-12-26T12:00:05.000Z" },
    ],
    exportedAt: "2026-12-26T12:00:10.000Z",
  };
}

beforeAll(async () => {
  await registerUser("alice", PASSWORD);
});

beforeEach(async () => {
  sandboxMock.failUpload = false;
  setAppSettingsForTests(resolveAppSettings(null));
  await prisma.nativeEvent.deleteMany({});
  await prisma.nativeHandoff.deleteMany({});
  await prisma.nativeChatLink.deleteMany({});
  await prisma.nativeCloudTask.deleteMany({});
  await prisma.nativeToken.deleteMany({});
  await prisma.nativeDevice.deleteMany({});
  await prisma.mobileTask.deleteMany({});
  for (const chat of await prisma.chat.findMany()) {
    await prisma.message.deleteMany({ where: { chatId: chat.id } });
  }
  await prisma.agentToolCall.deleteMany({});
  await prisma.agentArtifact.deleteMany({});
  await prisma.agentSession.deleteMany({});
  await prisma.chat.deleteMany({});
});

afterEach(() => {
  setAppSettingsForTests(resolveAppSettings(null));
});

afterAll(async () => {
  await prisma.$disconnect().catch(() => undefined);
  testDb.cleanup();
});

describe("handoff safety", () => {
  it("preserves existing messages when commit file upload fails", async () => {
    const first = await login();
    const ctx = await resolveNativeAuth(authRequest(first.tokens.accessToken));

    const original = await createNativeHandoff(ctx, {
      direction: "to_cloud",
      localChatId: "local-safety-1",
      idempotencyKey: "idem-safety-1",
      manifest: { files: [], totalBytes: 0 },
      transcript: makeTranscript("Original"),
      autoContinue: false,
    });
    const originalCommit = await commitNativeHandoff(ctx, original.handoff.id, {});
    const chatId = originalCommit.chatId!;

    // Detach to the desktop, then try to return with a file upload that fails.
    const pull = await createNativeHandoff(ctx, {
      direction: "to_desktop",
      localChatId: "local-safety-1",
      existingChatId: chatId,
      idempotencyKey: "idem-safety-pull",
      manifest: { files: [], totalBytes: 0 },
      transcript: { version: 1, messages: [], exportedAt: "2026-12-26T12:00:00.000Z" },
      autoContinue: false,
    });
    await commitNativeHandoff(ctx, pull.handoff.id, {});

    const returning = await createNativeHandoff(ctx, {
      direction: "to_cloud",
      localChatId: "local-safety-1",
      idempotencyKey: "idem-safety-return",
      manifest: {
        files: [{ path: "notes.txt", size: 3 }],
        totalBytes: 3,
      },
      transcript: makeTranscript("Replacement"),
      autoContinue: false,
    });
    await uploadNativeHandoffFile({
      ctx,
      handoffId: returning.handoff.id,
      rawPath: "notes.txt",
      request: new Request("http://localhost/upload", {
        method: "PUT",
        body: "abc",
      }),
    });

    sandboxMock.failUpload = true;
    await expect(commitNativeHandoff(ctx, returning.handoff.id, {})).rejects.toThrow();

    // Old transcript + activeLeafId untouched, and handoff reverted to ready.
    const detail = await getChatDetailForUser(first.user.id, chatId, ctx.auth.userKey);
    expect(detail!.messages.map((m) => m.content)).toEqual(["Original", "Answer: Original"]);
    const row = await prisma.nativeHandoff.findUnique({ where: { id: returning.handoff.id } });
    expect(row?.status).toBe("ready");
  });

  it("stop route durably cancels a pending continuation and the sweeper skips it", async () => {
    const first = await login("install-safety-2");
    const ctx = await resolveNativeAuth(authRequest(first.tokens.accessToken));
    const created = await createNativeHandoff(ctx, {
      direction: "to_cloud",
      localChatId: "local-safety-2",
      idempotencyKey: "idem-safety-2",
      manifest: { files: [], totalBytes: 0 },
      transcript: makeTranscript("Pending"),
      autoContinue: false,
    });
    const committed = await commitNativeHandoff(ctx, created.handoff.id, {});
    const chatId = committed.chatId!;
    const session = await prisma.agentSession.findUnique({ where: { chatId } });
    expect(session).toBeTruthy();

    // Simulate a pending continuation left after commit/crash.
    const pendingState = {
      files: {},
      continuation: { state: "pending", attempts: 0, baseline: new Date().toISOString() },
    };
    await prisma.nativeHandoff.update({
      where: { id: created.handoff.id },
      data: { autoContinue: true, transferStateJson: JSON.stringify(pendingState) },
    });

    const stopRes = await postNativeStop(
      new Request(`http://localhost/api/native/v1/agent/sessions/${session!.id}/stop`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${first.tokens.accessToken}`,
          [NATIVE_PROTOCOL_HEADER]: "1",
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ sessionId: session!.id }) },
    );
    expect(stopRes.status).toBe(200);
    const stopBody = (await stopRes.json()) as { stopped: boolean; continuationCancelled?: boolean };
    expect(stopBody.stopped).toBe(true);
    expect(stopBody.continuationCancelled).toBe(true);

    const row = await prisma.nativeHandoff.findUnique({ where: { id: created.handoff.id! } });
    const state = JSON.parse(row!.transferStateJson ?? "{}") as {
      continuation?: { state: string };
    };
    expect(state.continuation?.state).toBe("cancelled");

    // Neither the sweeper nor a direct invocation may resume a stopped run.
    expect(await resumePendingHandoffContinuations()).toBe(0);
    await runHandoffContinuation(created.handoff.id!);
    const detail = await getChatDetailForUser(first.user.id, chatId, ctx.auth.userKey);
    expect(detail!.messages).toHaveLength(2);
    expect(await cancelHandoffContinuationsForChat(chatId)).toBe(0);
  });
});
