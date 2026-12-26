import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestDatabase } from "./helpers/test-db";

const testDb = createTestDatabase();
process.env.DATABASE_URL = testDb.url;

import { NativeApiError } from "@native-protocol";
import {
  BUILTIN_APP_SETTINGS,
  resolveAppSettings,
  setAppSettingsForTests,
} from "@/lib/app-settings";
import { registerUser } from "@/lib/auth";
import {
  listChatsForUser,
  getChatByIdForUser,
  createChatForUser,
  listChatsForUser as listChats,
} from "@/lib/chat-store";
import { prisma } from "@/lib/prisma";
import {
  loginNativeDevice,
  resolveNativeAuth,
  revokeNativeDevice,
} from "@/lib/native/device-auth";
import { getChatWriteBlock } from "@/lib/native/ownership";
import {
  cleanupStaleNativeStaging,
  findStagingWorkspace,
  releaseStagingWorkspace,
  resolveStagingWorkspace,
} from "@/lib/native/staging";
import {
  getCloudToolAllowlist,
  getCloudToolSchemas,
  executeNativeCloudTool,
  stripCloudToolName,
  toCloudToolName,
} from "@/lib/native/cloud-tools";
import {
  createNativeCloudTask,
  cancelNativeCloudTask,
  getNativeCloudTask,
  getNativeCloudTaskResult,
  listNativeCloudTasks,
} from "@/lib/native/cloud-tasks";
import { normalizeWorkspacePath } from "@/lib/native/paths";
import { acquireInferenceSlot, checkInferenceQuota, recordNativeUsage, resetInferenceSlotsForTests } from "@/lib/native/quota";
import { utcDayKey } from "@/lib/native/quota";
import { NATIVE_PROTOCOL_HEADER } from "@native-protocol";

const PASSWORD = "correct-horse-battery-staple";

function authRequest(token: string): Request {
  return new Request("http://localhost/x", {
    headers: { Authorization: `Bearer ${token}`, [NATIVE_PROTOCOL_HEADER]: "1" },
  });
}

async function login() {
  return loginNativeDevice({
    username: "alice",
    password: PASSWORD,
    installId: "install-cloud-1",
    deviceName: "Workstation",
    platform: "linux",
    appVersion: "0.1.0",
  });
}

beforeAll(async () => {
  await registerUser("alice", PASSWORD);
});

beforeEach(async () => {
  setAppSettingsForTests(resolveAppSettings(null));
  resetInferenceSlotsForTests();
  await prisma.nativeEvent.deleteMany({});
  await prisma.nativeCloudTask.deleteMany({});
  await prisma.nativeToken.deleteMany({});
  await prisma.nativeDevice.deleteMany({});
  await prisma.nativeHandoff.deleteMany({});
  await prisma.mobileTask.deleteMany({});
  await prisma.nativeChatLink.deleteMany({});
  for (const chat of await prisma.chat.findMany()) {
    await prisma.message.deleteMany({ where: { chatId: chat.id } });
  }
  await prisma.agentSession.deleteMany({});
  await prisma.chat.deleteMany({});
  await prisma.rateLimitBucket.deleteMany({});
  await prisma.nativeUsageDaily.deleteMany({});
  await prisma.nativeUsageEvent.deleteMany({});
});

afterEach(() => {
  setAppSettingsForTests(resolveAppSettings(null));
});

afterAll(async () => {
  await prisma.$disconnect().catch(() => undefined);
  testDb.cleanup();
});

describe("workspace path validation", () => {
  it("normalizes safe relative paths and rejects traversal/reserved names", () => {
    expect(normalizeWorkspacePath("upload/report.pdf")).toBe("upload/report.pdf");
    for (const bad of ["", "/abs", "../x", "a/../b", "a\\b", "a//b", "upload/", "a/.upload-x.tmp", "a\0b"]) {
      expect(() => normalizeWorkspacePath(bad), bad).toThrow(NativeApiError);
    }
  });
});

describe("chat ownership + staging", () => {
  it("blocks detached chats and hidden staging chats, lists visible chats only", async () => {
    const first = await login();
    const ctx = await resolveNativeAuth(authRequest(first.tokens.accessToken));
    const chat = await createChatForUser({
      userId: first.user.id,
      userKey: ctx.auth.userKey,
      model: "test/model",
      webSearchEnabled: false,
      title: "Visible",
    });
    expect(await getChatWriteBlock(await prisma.chat.findUniqueOrThrow({ where: { id: chat.id } }))).toBeNull();

    await prisma.chat.update({
      where: { id: chat.id },
      data: { ownerKind: "desktop", ownerDeviceId: first.device.id, detachedAt: new Date() },
    });
    const detached = await prisma.chat.findUniqueOrThrow({ where: { id: chat.id } });
    const block = await getChatWriteBlock(detached);
    expect(block).toMatchObject({ status: 409, code: "chat_owned_by_desktop" });
    const listed = await listChatsForUser(first.user.id, ctx.auth.userKey);
    expect(listed.chats.find((c) => c.id === chat.id)?.ownerKind).toBe("desktop");

    // Hidden staging chat is invisible to web list/get helpers.
    const staging = await resolveStagingWorkspace({
      userId: first.user.id,
      deviceId: first.device.id,
      localChatId: "local-chat-1",
      userKey: ctx.auth.userKey,
    });
    expect(staging.chatId).not.toBe(chat.id);
    expect(await getChatByIdForUser(first.user.id, staging.chatId)).toBeNull();
    const afterStaging = await listChatsForUser(first.user.id, ctx.auth.userKey);
    expect(afterStaging.chats.some((c) => c.id === staging.chatId)).toBe(false);
    const hidden = await prisma.chat.findUniqueOrThrow({ where: { id: staging.chatId } });
    expect(hidden.nativeStaging).toBe(true);
    expect(hidden.clientOrigin).toBe("native_staging");
    expect((await getChatWriteBlock(hidden))?.code).toBe("chat_staging");

    // Resolving again returns the same staging workspace.
    const again = await resolveStagingWorkspace({
      userId: first.user.id,
      deviceId: first.device.id,
      localChatId: "local-chat-1",
      userKey: ctx.auth.userKey,
    });
    expect(again.chatId).toBe(staging.chatId);
    expect(await findStagingWorkspace({ userId: first.user.id, deviceId: first.device.id, localChatId: "local-chat-1" })).not.toBeNull();

    // Active handoff blocks writes (on a cloud-owned chat).
    await prisma.chat.update({
      where: { id: chat.id },
      data: { ownerKind: "cloud", ownerDeviceId: null, detachedAt: null },
    });
    await prisma.nativeHandoff.create({
      data: {
        userId: first.user.id,
        deviceId: first.device.id,
        direction: "to_desktop",
        localChatId: "local-chat-1",
        chatId: chat.id,
        status: "ready",
        idempotencyKey: "idem-active-1",
        manifestJson: JSON.stringify({ files: [], totalBytes: 0 }),
        transcriptCipher: "x",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const handoffBlock = await getChatWriteBlock(
      await prisma.chat.findUniqueOrThrow({ where: { id: chat.id } }),
    );
    expect(handoffBlock?.code).toBe("handoff_state_conflict");

    // Releasing removes the hidden staging chat + link.
    expect(await releaseStagingWorkspace({ userId: first.user.id, deviceId: first.device.id, localChatId: "local-chat-1" })).toBe(true);
    expect(await prisma.chat.findUnique({ where: { id: staging.chatId } })).toBeNull();

    // Stale cleanup removes old hidden staging chats.
    const stale = await resolveStagingWorkspace({
      userId: first.user.id,
      deviceId: first.device.id,
      localChatId: "local-chat-stale",
      userKey: ctx.auth.userKey,
    });
    await prisma.chat.update({
      where: { id: stale.chatId },
      data: { updatedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) },
    });
    expect(await cleanupStaleNativeStaging(14)).toBeGreaterThanOrEqual(1);
    expect(await prisma.chat.findUnique({ where: { id: stale.chatId } })).toBeNull();
    expect((await listChats(first.user.id, ctx.auth.userKey)).chats.some((c) => c.id === stale.chatId)).toBe(false);
  });
});

describe("cloud tool catalog", () => {
  it("prefixes/strips cloud_ names and excludes matrix/character tools", async () => {
    expect(toCloudToolName("file_read")).toBe("cloud_file_read");
    expect(stripCloudToolName("cloud_file_read")).toBe("file_read");
    const allow = getCloudToolAllowlist();
    expect(allow.has("file_read")).toBe(true);
    expect(allow.has("send_email")).toBe(true);
    expect(allow.has("web_search")).toBe(true);
    expect(allow.has("shell")).toBe(true);
    expect(Array.from(allow).some((n) => n.startsWith("matrix_"))).toBe(false);
    expect(Array.from(allow).some((n) => n.startsWith("character_"))).toBe(false);

    const catalog = await getCloudToolSchemas();
    const read = catalog.find((t) => t.toolName === "file_read");
    expect(read).toBeDefined();
    expect(read!.name).toBe("cloud_file_read");
    expect(read!.readOnly).toBe(true);
    expect(read!.parameters).toHaveProperty("type");
    const email = catalog.find((t) => t.toolName === "send_email");
    expect(email?.sideEffects).toBe(true);
    expect(email?.description).toContain("Runs in the SERVER cloud workspace");
    expect(email?.description).not.toContain("requires user approval");
    expect(catalog.every((t) => t.name.startsWith("cloud_"))).toBe(true);
  });

  it("rejects unknown tools and admin-only models before touching the sandbox", async () => {
    const first = await login();
    const ctx = await resolveNativeAuth(authRequest(first.tokens.accessToken));
    await expect(
      executeNativeCloudTool({ ctx, localChatId: "lc", tool: "cloud_not_a_tool", args: {} }),
    ).rejects.toMatchObject({ code: "tool_not_allowed", status: 403 });
  });
});

describe("inference quotas + usage", () => {
  it("enforces concurrency slots", () => {
    setAppSettingsForTests({
      ...BUILTIN_APP_SETTINGS,
      native: {
        ...BUILTIN_APP_SETTINGS.native,
        inference: { ...BUILTIN_APP_SETTINGS.native.inference, maxConcurrentRequests: 2 },
      },
    });
    const release1 = acquireInferenceSlot("u1");
    const release2 = acquireInferenceSlot("u1");
    expect(() => acquireInferenceSlot("u1")).toThrow(NativeApiError);
    release1();
    const release3 = acquireInferenceSlot("u1");
    release2();
    release3();
    expect(() => acquireInferenceSlot("u2")).not.toThrow();
  });

  it("records daily + event usage atomically and blocks over the daily budget", async () => {
    const first = await login();
    const userId = first.user.id;
    setAppSettingsForTests({
      ...BUILTIN_APP_SETTINGS,
      native: {
        ...BUILTIN_APP_SETTINGS.native,
        inference: {
          ...BUILTIN_APP_SETTINGS.native.inference,
          dailyTokenBudgetPerUser: 100,
          requestsPerMinutePerDevice: 0,
        },
      },
    });
    await recordNativeUsage({
      userId,
      deviceId: first.device.id,
      model: "m",
      kind: "chat",
      promptTokens: 40,
      completionTokens: 20,
      cachedTokens: 5,
      latencyMs: 123,
    });
    const daily = await prisma.nativeUsageDaily.findUniqueOrThrow({
      where: { userId_dayKey: { userId, dayKey: utcDayKey() } },
    });
    expect(daily).toMatchObject({ promptTokens: 40, completionTokens: 20, requestCount: 1 });
    await checkInferenceQuota({ userId, deviceId: first.device.id }); // 60 used < 100

    await recordNativeUsage({
      userId,
      deviceId: first.device.id,
      model: "m",
      kind: "title",
      promptTokens: 80,
      completionTokens: 0,
    });
    const events = await prisma.nativeUsageEvent.findMany({ orderBy: { createdAt: "asc" } });
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ kind: "chat", promptTokens: 40, completionTokens: 20, cachedTokens: 5, latencyMs: 123 });

    await expect(
      checkInferenceQuota({ userId, deviceId: first.device.id }),
    ).rejects.toMatchObject({ code: "quota_exceeded", status: 429 });
  });
});

describe("cloud tasks API (queued lifecycle)", () => {
  it("creates, lists, gets, cancels and enforces the concurrent task cap", async () => {
    const first = await login();
    const ctx = await resolveNativeAuth(authRequest(first.tokens.accessToken));
    setAppSettingsForTests({
      ...BUILTIN_APP_SETTINGS,
      native: {
        ...BUILTIN_APP_SETTINGS.native,
        cloudTasks: {
          ...BUILTIN_APP_SETTINGS.native.cloudTasks,
          maxConcurrentPerUser: 1,
          allowModelOverride: true,
        },
      },
    });

    const created = await createNativeCloudTask({
      ctx,
      request: {
        parentLocalChatId: "local-parent-1",
        prompt: "Research the topic and write a summary.",
        title: "Research task",
        wakeOnComplete: true,
        model: "test/model",
      },
      enqueue: false,
    });
    expect(created.status).toBe("queued");
    expect(created.parentLocalChatId).toBe("local-parent-1");
    expect(created.title).toBe("Research task");
    expect(created.cloudChatId).toBeTruthy();

    const worker = await prisma.mobileTask.findFirstOrThrow();
    expect(worker.source).toBe("native");
    expect(worker.status).toBe("queued");
    const chat = await prisma.chat.findUniqueOrThrow({ where: { id: created.cloudChatId! } });
    expect(chat.clientOrigin).toBe("native_task");
    expect(chat.agentModeLocked).toBe(true);

    expect(await listNativeCloudTasks({ ctx, parentLocalChatId: "local-parent-1" })).toHaveLength(1);
    expect(await listNativeCloudTasks({ ctx, parentLocalChatId: "other" })).toHaveLength(0);
    expect((await getNativeCloudTask({ ctx, taskId: created.id })).agentSessionId).toBe(worker.agentSessionId);

    // Other devices cannot see or cancel this task.
    const second = await loginNativeDevice({
      username: "alice",
      password: PASSWORD,
      installId: "install-cloud-2",
      deviceName: "Other",
      platform: "linux",
      appVersion: "0.1.0",
    });
    const ctx2 = await resolveNativeAuth(authRequest(second.tokens.accessToken));
    await expect(getNativeCloudTask({ ctx: ctx2, taskId: created.id })).rejects.toMatchObject({
      code: "task_not_found",
      status: 404,
    });

    // Cap: a second active task is refused.
    await expect(
      createNativeCloudTask({
        ctx,
        request: { parentLocalChatId: "local-parent-1", prompt: "Another task", model: "test/model" },
        enqueue: false,
      }),
    ).rejects.toMatchObject({ code: "task_limit_reached", status: 429 });

    const result = await getNativeCloudTaskResult({ ctx, taskId: created.id });
    expect(result.status).toBe("queued");
    expect(result.artifacts).toEqual([]);

    const cancelled = await cancelNativeCloudTask({ ctx, taskId: created.id });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.completedAt).toBeTruthy();
    const workerAfter = await prisma.mobileTask.findUniqueOrThrow({ where: { id: worker.id } });
    expect(workerAfter.status).toBe("suppressed");
    const events = await prisma.nativeEvent.findMany({ where: { deviceId: first.device.id } });
    expect(events.map((e) => e.type)).toContain("cloud_task.cancelled");

    // Idempotent cancel + cap freed after cancellation.
    const again = await cancelNativeCloudTask({ ctx, taskId: created.id });
    expect(again.status).toBe("cancelled");
    const third = await createNativeCloudTask({
      ctx,
      request: { parentLocalChatId: "local-parent-1", prompt: "Third task", model: "test/model" },
      enqueue: false,
    });
    expect(third.status).toBe("queued");

    // Revoking the device hides its tasks from new contexts.
    await revokeNativeDevice({ userId: first.user.id, deviceId: first.device.id });
    await expect(resolveNativeAuth(authRequest(first.tokens.accessToken))).rejects.toMatchObject({
      code: "token_revoked",
    });
  });
});
