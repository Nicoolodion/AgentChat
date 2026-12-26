import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestDatabase } from "./helpers/test-db";

const testDb = createTestDatabase();
process.env.DATABASE_URL = testDb.url;

import {
  NATIVE_PROTOCOL_HEADER,
  type Transcript,
} from "@native-protocol";
import {
  BUILTIN_APP_SETTINGS,
  resolveAppSettings,
  setAppSettingsForTests,
} from "@/lib/app-settings";
import { registerUser } from "@/lib/auth";
import { getChatByIdForUser, getChatDetailForUser, listChatsForUser } from "@/lib/chat-store";
import { prisma } from "@/lib/prisma";
import {
  loginNativeDevice,
  resolveNativeAuth,
} from "@/lib/native/device-auth";
import {
  abortNativeHandoff,
  cleanupExpiredHandoffs,
  commitNativeHandoff,
  createNativeHandoff,
  getNativeHandoff,
  uploadNativeHandoffFile,
} from "@/lib/native/handoffs";
import { getChatWriteBlock } from "@/lib/native/ownership";

const PASSWORD = "correct-horse-battery-staple";

function authRequest(token: string): Request {
  return new Request("http://localhost/x", {
    headers: { Authorization: `Bearer ${token}`, [NATIVE_PROTOCOL_HEADER]: "1" },
  });
}

async function login(installId = "install-handoff-1") {
  return loginNativeDevice({
    username: "alice",
    password: PASSWORD,
    installId,
    deviceName: "Workstation",
    platform: "linux",
    appVersion: "0.1.0",
  });
}

function makeTranscript(text = "Hi from desktop"): Transcript {
  return {
    version: 1,
    title: "Imported chat",
    model: "test/model",
    mode: "local",
    messages: [
      {
        id: "m1",
        role: "user",
        content: text,
        createdAt: "2026-12-26T12:00:00.000Z",
      },
      {
        id: "m2",
        role: "assistant",
        content: "Answer from desktop",
        reasoning: "Thinking on desktop",
        reasoningSegments: [{ text: "Thinking on desktop", beforeToolIndex: 0 }],
        contentSegments: [{ text: "Answer from desktop", beforeToolIndex: 1 }],
        toolCalls: [
          {
            toolCallId: "call_1",
            toolName: "file_read",
            status: "success",
            arguments: { path: "notes.txt" },
            output: "notes",
            durationMs: 5,
            execution: "local",
          },
        ],
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        createdAt: "2026-12-26T12:00:05.000Z",
      },
    ],
    exportedAt: "2026-12-26T12:00:10.000Z",
  };
}

beforeAll(async () => {
  await registerUser("alice", PASSWORD);
});

beforeEach(async () => {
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

describe("handoff to_cloud -> to_desktop -> to_cloud", () => {
  it("moves a chat through the full ownership lifecycle and imports transcripts consistently", async () => {
    const first = await login();
    const ctx = await resolveNativeAuth(authRequest(first.tokens.accessToken));

    const created = await createNativeHandoff(ctx, {
      direction: "to_cloud",
      localChatId: "local-chat-1",
      idempotencyKey: "idem-handoff-1",
      manifest: { files: [], totalBytes: 0 },
      transcript: makeTranscript(),
      autoContinue: false,
      title: "Desktop imported title",
    });
    expect(created.handoff.status).toBe("ready");
    expect(created.files.uploadUrl).toContain(created.handoff.id);

    // Idempotent replay returns the same handoff row.
    const replay = await createNativeHandoff(ctx, {
      direction: "to_cloud",
      localChatId: "local-chat-1",
      idempotencyKey: "idem-handoff-1",
      manifest: { files: [], totalBytes: 0 },
      transcript: makeTranscript(),
      autoContinue: false,
      title: "Desktop imported title",
    });
    expect(replay.handoff.id).toBe(created.handoff.id);

    // Same key with a different payload is rejected.
    await expect(
      createNativeHandoff(ctx, {
        direction: "to_cloud",
        localChatId: "local-chat-1",
        idempotencyKey: "idem-handoff-1",
        manifest: { files: [], totalBytes: 0 },
        transcript: makeTranscript("different"),
        autoContinue: false,
      }),
    ).rejects.toMatchObject({ code: "handoff_idempotency_conflict", status: 409 });

    const committed = await commitNativeHandoff(ctx, created.handoff.id, {});
    expect(committed.chatId).toBeTruthy();
    expect(committed.handoff.status).toBe("completed");
    expect(committed.continuationStarted).toBe(false);

    const chatId = committed.chatId!;
    const detail = await getChatDetailForUser(first.user.id, chatId, ctx.auth.userKey);
    expect(detail).toBeTruthy();
    expect(detail!.title).toBe("Desktop imported title");
    expect(detail!.messages).toHaveLength(2);
    expect(detail!.messages[0]!.role).toBe("user");
    expect(detail!.messages[0]!.content).toBe("Hi from desktop");
    const assistant = detail!.messages[1]!;
    expect(assistant.content).toBe("Answer from desktop");
    expect(assistant.reasoning).toBe("Thinking on desktop");
    expect(assistant.reasoningSegments).toEqual([{ text: "Thinking on desktop", beforeToolIndex: 0 }]);
    expect(assistant.contentSegments).toEqual([{ text: "Answer from desktop", beforeToolIndex: 1 }]);
    expect(assistant.toolCalls).toEqual([
      {
        toolCallId: "call_1",
        toolName: "file_read",
        status: "success",
        arguments: { path: "notes.txt" },
        output: "notes",
        durationMs: 5,
      },
    ]);
    expect(assistant.usagePromptTokens).toBe(10);
    expect(assistant.usageCompletionTokens).toBe(5);
    expect(detail!.ownerKind).toBe("cloud");

    // Visible in the web chat list.
    const listed = await listChatsForUser(first.user.id, ctx.auth.userKey);
    expect(listed.chats.some((c) => c.id === chatId)).toBe(true);

    // Idempotent commit replay returns the same chat.
    const commitAgain = await commitNativeHandoff(ctx, created.handoff.id, {});
    expect(commitAgain.chatId).toBe(chatId);
    expect(commitAgain.handoff.status).toBe("completed");

    // ── Pull back to desktop ────────────────────────────────────────────────
    const pull = await createNativeHandoff(ctx, {
      direction: "to_desktop",
      localChatId: "local-chat-1",
      existingChatId: chatId,
      idempotencyKey: "idem-handoff-pull-1",
      manifest: { files: [], totalBytes: 0 },
      transcript: { version: 1, messages: [], exportedAt: "2026-12-26T12:00:00.000Z" },
      autoContinue: false,
    });
    expect(pull.handoff.status).toBe("ready");
    expect(pull.existingChat?.transcript.messages).toHaveLength(2);
    expect(pull.files.downloadUrl).toContain("/files");

    const pulled = await commitNativeHandoff(ctx, pull.handoff.id, {});
    expect(pulled.handoff.status).toBe("completed");

    const detachedRow = await prisma.chat.findUniqueOrThrow({ where: { id: chatId } });
    expect(detachedRow.ownerKind).toBe("desktop");
    expect(detachedRow.ownerDeviceId).toBe(first.device.id);
    expect(detachedRow.detachedAt).not.toBeNull();

    const block = await getChatWriteBlock(detachedRow);
    expect(block).toMatchObject({ code: "chat_owned_by_desktop", status: 409 });
    // Frozen history is still readable on web/native.
    const frozen = await getChatDetailForUser(first.user.id, chatId, ctx.auth.userKey);
    expect(frozen!.ownerKind).toBe("desktop");
    expect(frozen!.messages).toHaveLength(2);
    expect(frozen!.ownerDeviceName).toBe("Workstation");
    expect(await getChatByIdForUser(first.user.id, chatId)).not.toBeNull();

    // Another device cannot pull the detached chat.
    const second = await login("install-handoff-2");
    const ctx2 = await resolveNativeAuth(authRequest(second.tokens.accessToken));
    await expect(
      createNativeHandoff(ctx2, {
        direction: "to_desktop",
        localChatId: "local-chat-1",
        existingChatId: chatId,
        idempotencyKey: "idem-other-device",
        manifest: { files: [], totalBytes: 0 },
        transcript: { version: 1, messages: [], exportedAt: "2026-12-26T12:00:00.000Z" },
        autoContinue: false,
      }),
    ).rejects.toMatchObject({ code: "chat_owned_by_desktop", status: 409 });

    // ── Return to cloud: reuses the detached chat and replaces the transcript ──
    const back = await createNativeHandoff(ctx, {
      direction: "to_cloud",
      localChatId: "local-chat-1",
      idempotencyKey: "idem-handoff-back-1",
      manifest: { files: [], totalBytes: 0 },
      transcript: makeTranscript("Back on cloud"),
      autoContinue: false,
      title: "Back on cloud title",
    });
    expect(back.handoff.chatId).toBe(chatId);
    const returned = await commitNativeHandoff(ctx, back.handoff.id, {});
    expect(returned.chatId).toBe(chatId);

    const cloudRow = await prisma.chat.findUniqueOrThrow({ where: { id: chatId } });
    expect(cloudRow.ownerKind).toBe("cloud");
    expect(cloudRow.ownerDeviceId).toBeNull();
    expect(cloudRow.detachedAt).toBeNull();

    const replaced = await getChatDetailForUser(first.user.id, chatId, ctx.auth.userKey);
    expect(replaced!.title).toBe("Back on cloud title");
    expect(replaced!.messages.map((m) => m.content)).toEqual([
      "Back on cloud",
      "Answer from desktop",
    ]);
  });

  it("rejects to_desktop while a run is active", async () => {
    const first = await login();
    const ctx = await resolveNativeAuth(authRequest(first.tokens.accessToken));
    const back = await createNativeHandoff(ctx, {
      direction: "to_cloud",
      localChatId: "local-chat-run",
      idempotencyKey: "idem-run-1",
      manifest: { files: [], totalBytes: 0 },
      transcript: makeTranscript(),
      autoContinue: false,
    });
    const committed = await commitNativeHandoff(ctx, back.handoff.id, {});
    await prisma.agentSession.updateMany({
      where: { chatId: committed.chatId! },
      data: { status: "thinking" },
    });
    await expect(
      createNativeHandoff(ctx, {
        direction: "to_desktop",
        localChatId: "local-chat-run",
        existingChatId: committed.chatId!,
        idempotencyKey: "idem-run-pull",
        manifest: { files: [], totalBytes: 0 },
        transcript: { version: 1, messages: [], exportedAt: "2026-12-26T12:00:00.000Z" },
        autoContinue: false,
      }),
    ).rejects.toMatchObject({ code: "run_active", status: 409 });
  });
});

describe("handoff validation, abort and expiry", () => {
  it("requires manifest files to be uploaded before commit and validates hashes", async () => {
    const first = await login();
    const ctx = await resolveNativeAuth(authRequest(first.tokens.accessToken));
    const created = await createNativeHandoff(ctx, {
      direction: "to_cloud",
      localChatId: "local-chat-files",
      idempotencyKey: "idem-files-1",
      manifest: {
        files: [{ path: "upload/a.txt", size: 5, sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }],
        totalBytes: 5,
      },
      transcript: makeTranscript(),
      autoContinue: false,
    });
    expect(created.handoff.status).toBe("uploading");

    // Missing upload -> commit refused.
    await expect(
      commitNativeHandoff(ctx, created.handoff.id, {}),
    ).rejects.toMatchObject({ code: "handoff_state_conflict", status: 409 });

    // Unlisted path is refused.
    await expect(
      uploadNativeHandoffFile({
        ctx,
        handoffId: created.handoff.id,
        rawPath: "upload/other.txt",
        request: new Request("http://localhost/upload", { method: "PUT", body: "hello" }),
      }),
    ).rejects.toMatchObject({ code: "invalid_request", status: 400 });

    // Hash mismatch is rejected and leaves the handoff uploadable.
    await expect(
      uploadNativeHandoffFile({
        ctx,
        handoffId: created.handoff.id,
        rawPath: "upload/a.txt",
        request: new Request("http://localhost/upload", { method: "PUT", body: "hello" }),
      }),
    ).rejects.toMatchObject({ code: "handoff_hash_mismatch", status: 422 });

    const summary = await getNativeHandoff(ctx, created.handoff.id);
    expect(summary.handoff.status).toBe("uploading");
  });

  it("aborts idempotently and cleans up expired transfers", async () => {
    const first = await login();
    const ctx = await resolveNativeAuth(authRequest(first.tokens.accessToken));
    const created = await createNativeHandoff(ctx, {
      direction: "to_cloud",
      localChatId: "local-chat-abort",
      idempotencyKey: "idem-abort-1",
      manifest: { files: [], totalBytes: 0 },
      transcript: makeTranscript(),
      autoContinue: false,
    });
    const aborted = await abortNativeHandoff(ctx, created.handoff.id);
    expect(aborted.status).toBe("aborted");
    const again = await abortNativeHandoff(ctx, created.handoff.id);
    expect(again.status).toBe("aborted");
    await expect(commitNativeHandoff(ctx, created.handoff.id, {})).rejects.toMatchObject({
      code: "handoff_state_conflict",
      status: 409,
    });

    const expiring = await createNativeHandoff(ctx, {
      direction: "to_cloud",
      localChatId: "local-chat-expire",
      idempotencyKey: "idem-expire-1",
      manifest: { files: [], totalBytes: 0 },
      transcript: makeTranscript(),
      autoContinue: false,
    });
    await prisma.nativeHandoff.update({
      where: { id: expiring.handoff.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await getNativeHandoff(ctx, expiring.handoff.id);
    expect(expired.handoff.status).toBe("expired");
    await expect(commitNativeHandoff(ctx, expiring.handoff.id, {})).rejects.toMatchObject({
      code: "handoff_expired",
      status: 410,
    });
    expect(await cleanupExpiredHandoffs()).toBeGreaterThanOrEqual(0);
  });

  it("enforces transfer caps from native settings", async () => {
    const first = await login();
    const ctx = await resolveNativeAuth(authRequest(first.tokens.accessToken));
    setAppSettingsForTests({
      ...BUILTIN_APP_SETTINGS,
      native: {
        ...BUILTIN_APP_SETTINGS.native,
        handoff: { ...BUILTIN_APP_SETTINGS.native.handoff, maxFiles: 1, maxTotalBytes: 10 },
      },
    });
    await expect(
      createNativeHandoff(ctx, {
        direction: "to_cloud",
        localChatId: "local-chat-cap",
        idempotencyKey: "idem-cap-1",
        manifest: {
          files: [
            { path: "upload/a.txt", size: 2 },
            { path: "upload/b.txt", size: 2 },
          ],
          totalBytes: 4,
        },
        transcript: makeTranscript(),
        autoContinue: false,
      }),
    ).rejects.toMatchObject({ code: "payload_too_large", status: 413 });

    await expect(
      createNativeHandoff(ctx, {
        direction: "to_cloud",
        localChatId: "local-chat-cap",
        idempotencyKey: "idem-cap-2",
        manifest: { files: [{ path: "upload/a.txt", size: 20 }], totalBytes: 20 },
        transcript: makeTranscript(),
        autoContinue: false,
      }),
    ).rejects.toMatchObject({ code: "payload_too_large", status: 413 });
  });
});
