import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestDatabase } from "./helpers/test-db";

const testDb = createTestDatabase();
process.env.DATABASE_URL = testDb.url;

const runMock = vi.hoisted(() => ({
  calls: [] as Array<Record<string, unknown>>,
  mode: "ok" as "ok" | "abort" | "error",
}));

vi.mock("@/lib/agent/orchestrator", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent/orchestrator")>();
  return {
    ...actual,
    runAgentExecution: vi.fn(async (input: Record<string, unknown>) => {
      runMock.calls.push(input);
      if (runMock.mode === "abort") {
        const err = new Error("Stopped by user");
        err.name = "AbortError";
        throw err;
      }
      if (runMock.mode === "error") {
        throw new Error("boom");
      }
      return { content: "mocked answer", toolCallsCount: 0, runDurationMs: 1 };
    }),
  };
});

import { NATIVE_PROTOCOL_HEADER } from "@native-protocol";
import { resolveAppSettings, setAppSettingsForTests } from "@/lib/app-settings";
import { loginUser, registerUser } from "@/lib/auth";
import { env } from "@/lib/env";
import {
  appendMessageToChat,
  createChatForUser,
  getChatDetailForUser,
  listChatsForUser,
} from "@/lib/chat-store";
import { prisma } from "@/lib/prisma";
import { loginNativeDevice, resetNativeAuthThrottleForTests, resolveNativeAuth } from "@/lib/native/device-auth";
import {
  beginQuestion,
  getPendingQuestion,
  resetAskUserStateForTests,
} from "@/lib/agent/ask-user";
import { agentSignals } from "@/lib/agent/runner-store";
import {
  commitNativeHandoff,
  createNativeHandoff,
} from "@/lib/native/handoffs";
import { resetStagingLocksForTests, resolveStagingWorkspace } from "@/lib/native/staging";
import type { Transcript } from "@native-protocol";

const PASSWORD = "correct-horse-battery-staple";

const postSwipe = (await import("@/app/api/chats/[chatId]/messages/[messageId]/swipe/route")).POST;
const postMessages = (await import("@/app/api/chats/[chatId]/messages/route")).POST;
const postContinue = (await import("@/app/api/chats/[chatId]/messages/[messageId]/continue/route")).POST;
const deleteMessage = (await import("@/app/api/chats/[chatId]/messages/[messageId]/route")).DELETE;
const patchChat = (await import("@/app/api/chats/[chatId]/route")).PATCH;
const deleteChat = (await import("@/app/api/chats/[chatId]/route")).DELETE;
const postAnswer = (await import("@/app/api/agent/sessions/[sessionId]/answer/route")).POST;
const getSession = (await import("@/app/api/agent/sessions/[sessionId]/route")).GET;
const patchSession = (await import("@/app/api/agent/sessions/[sessionId]/route")).PATCH;
const deleteSession = (await import("@/app/api/agent/sessions/[sessionId]/route")).DELETE;
const postStop = (await import("@/app/api/agent/sessions/[sessionId]/stop/route")).POST;
const getActiveSessions = (await import("@/app/api/agent/sessions/route")).GET;
const postExecute = (await import("@/app/api/agent/sessions/[sessionId]/execute/route")).POST;
const postNativeExecute = (
  await import("@/app/api/native/v1/agent/sessions/[sessionId]/execute/route")
).POST;
const getNativeMessages = (
  await import("@/app/api/native/v1/chats/[chatId]/messages/route")
).GET;

function params<T extends Record<string, string>>(value: T) {
  return { params: Promise.resolve(value) };
}

async function loginDevice(installId = "install-merge-1") {
  const res = await loginNativeDevice({
    username: "alice",
    password: PASSWORD,
    installId,
    deviceName: "Workstation",
    platform: "linux",
    appVersion: "0.1.0",
  });
  const ctx = await resolveNativeAuth(
    new Request("http://localhost/x", {
      headers: {
        Authorization: `Bearer ${res.tokens.accessToken}`,
        [NATIVE_PROTOCOL_HEADER]: "1",
      },
    }),
  );
  return { res, ctx, bearer: res.tokens.accessToken };
}

async function webAuth() {
  const { token } = await loginUser("alice", PASSWORD);
  return {
    cookie: `${env.COOKIE_NAME}=${token}`,
    csrf: "ChatInterface",
  };
}

function webRequest(
  url: string,
  method: string,
  auth: { cookie: string; csrf: string },
  body?: unknown,
): Request {
  return new Request(url, {
    method,
    headers: {
      cookie: auth.cookie,
      "x-requested-with": auth.csrf,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function nativeRequest(
  url: string,
  bearer: string,
  method = "GET",
  body?: unknown,
): Request {
  return new Request(url, {
    method,
    headers: {
      Authorization: `Bearer ${bearer}`,
      [NATIVE_PROTOCOL_HEADER]: "1",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function makeTranscript(userText: string, assistantText: string): Transcript {
  return {
    version: 1,
    title: "Imported",
    model: "test/model",
    mode: "local",
    messages: [
      {
        id: "m1",
        role: "user",
        content: userText,
        createdAt: "2026-12-26T12:00:00.000Z",
      },
      {
        id: "m2",
        role: "assistant",
        content: assistantText,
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
  resetAskUserStateForTests();
  resetNativeAuthThrottleForTests();
  resetStagingLocksForTests();
  runMock.calls.length = 0;
  runMock.mode = "ok";
  await prisma.nativeEvent.deleteMany({});
  await prisma.nativeHandoff.deleteMany({});
  await prisma.nativeChatLink.deleteMany({});
  await prisma.nativeCloudTask.deleteMany({});
  await prisma.nativeToken.deleteMany({});
  await prisma.nativeDevice.deleteMany({});
  await prisma.mobileTask.deleteMany({});
  await prisma.agentToolCall.deleteMany({});
  await prisma.agentArtifact.deleteMany({});
  await prisma.agentSession.deleteMany({});
  await prisma.message.deleteMany({});
  await prisma.chat.deleteMany({});
  await prisma.session.deleteMany({});
  await prisma.rateLimitBucket.deleteMany({});
});

afterEach(() => {
  setAppSettingsForTests(resolveAppSettings(null));
  resetAskUserStateForTests();
});

afterAll(async () => {
  await prisma.$disconnect().catch(() => undefined);
  testDb.cleanup();
});

describe("ownership guards on new branching + agent routes", () => {
  it("blocks detached, handoff, and staging chats before validation/mutation", async () => {
    const { res, ctx } = await loginDevice();
    const auth = await webAuth();
    const chat = await createChatForUser({
      userId: res.user.id,
      userKey: ctx.auth.userKey,
      model: "test/model",
      webSearchEnabled: false,
      title: "Branched chat",
    });

    const u1 = await appendMessageToChat({
      chatId: chat.id,
      role: "user",
      content: "root",
      userKey: ctx.auth.userKey,
    });
    const a1 = await appendMessageToChat({
      chatId: chat.id,
      role: "assistant",
      content: "answer",
      userKey: ctx.auth.userKey,
    });
    const a1b = await appendMessageToChat({
      chatId: chat.id,
      role: "assistant",
      parentId: u1.id,
      content: "hidden sibling",
      userKey: ctx.auth.userKey,
    });
    expect(a1.parentId).toBe(u1.id);

    const session = await prisma.agentSession.create({
      data: { chatId: chat.id, userId: res.user.id, status: "idle", workspacePath: "" },
    });
    const question = beginQuestion({
      sessionId: session.id,
      toolCallId: "tc1",
      question: "Pick one",
      options: [{ label: "A" }, { label: "B" }],
    });
    if (!question.ok) throw new Error(question.error);

    await prisma.chat.update({
      where: { id: chat.id },
      data: { ownerKind: "desktop", ownerDeviceId: res.device.id, detachedAt: new Date() },
    });

    const swipeRes = await postSwipe(
      webRequest(`http://localhost/api/chats/${chat.id}/messages/${a1b.id}/swipe`, "POST", auth, {
        direction: -1,
      }),
      params({ chatId: chat.id, messageId: a1b.id }),
    );
    expect(swipeRes.status).toBe(409);
    expect(await swipeRes.json()).toMatchObject({ code: "chat_owned_by_desktop" });
    expect((await prisma.chat.findUniqueOrThrow({ where: { id: chat.id } })).activeLeafId).toBe(a1b.id);

    // New upstream write routes and branch validations must hit ownership first.
    const answerRes = await postAnswer(
      webRequest(`http://localhost/api/agent/sessions/${session.id}/answer`, "POST", auth, {
        questionId: question.question.questionId,
        answers: ["A"],
      }),
      params({ sessionId: session.id }),
    );
    expect(answerRes.status).toBe(409);
    expect(await answerRes.json()).toMatchObject({ code: "chat_owned_by_desktop" });
    expect(getPendingQuestion(session.id)?.questionId).toBe(question.question.questionId);

    const messagesRes = await postMessages(
      webRequest(`http://localhost/api/chats/${chat.id}/messages`, "POST", auth, {
        rerollMessageId: "does-not-exist",
      }),
      params({ chatId: chat.id }),
    );
    expect(messagesRes.status).toBe(409);
    expect(await messagesRes.json()).toMatchObject({ code: "chat_owned_by_desktop" });

    const continueRes = await postContinue(
      webRequest(
        `http://localhost/api/chats/${chat.id}/messages/does-not-exist/continue`,
        "POST",
        auth,
        {},
      ),
      params({ chatId: chat.id, messageId: "does-not-exist" }),
    );
    expect(continueRes.status).toBe(409);
    expect(await continueRes.json()).toMatchObject({ code: "chat_owned_by_desktop" });

    const deleteMsgRes = await deleteMessage(
      webRequest(`http://localhost/api/chats/${chat.id}/messages/${a1.id}`, "DELETE", auth),
      params({ chatId: chat.id, messageId: a1.id }),
    );
    expect(deleteMsgRes.status).toBe(409);
    expect(await deleteMsgRes.json()).toMatchObject({ code: "chat_owned_by_desktop" });
    expect(await prisma.message.findUnique({ where: { id: a1.id } })).not.toBeNull();

    const patchSessionRes = await patchSession(
      webRequest(`http://localhost/api/agent/sessions/${session.id}`, "PATCH", auth, {
        status: "idle",
      }),
      params({ sessionId: session.id }),
    );
    expect(patchSessionRes.status).toBe(409);
    expect(await patchSessionRes.json()).toMatchObject({ code: "chat_owned_by_desktop" });

    const deleteSessionRes = await deleteSession(
      webRequest(`http://localhost/api/agent/sessions/${session.id}`, "DELETE", auth),
      params({ sessionId: session.id }),
    );
    expect(deleteSessionRes.status).toBe(409);
    expect(await deleteSessionRes.json()).toMatchObject({ code: "chat_owned_by_desktop" });

    const stopRes = await postStop(
      webRequest(`http://localhost/api/agent/sessions/${session.id}/stop`, "POST", auth, {}),
      params({ sessionId: session.id }),
    );
    expect(stopRes.status).toBe(409);
    expect(await stopRes.json()).toMatchObject({ code: "chat_owned_by_desktop" });

    const patchChatRes = await patchChat(
      webRequest(`http://localhost/api/chats/${chat.id}`, "PATCH", auth, { title: "Blocked" }),
      params({ chatId: chat.id }),
    );
    expect(patchChatRes.status).toBe(409);
    expect(await patchChatRes.json()).toMatchObject({ code: "chat_owned_by_desktop" });

    const deleteChatRes = await deleteChat(
      webRequest(`http://localhost/api/chats/${chat.id}`, "DELETE", auth),
      params({ chatId: chat.id }),
    );
    expect(deleteChatRes.status).toBe(409);
    expect(await prisma.chat.findUnique({ where: { id: chat.id } })).not.toBeNull();

    // Active handoff lease blocks the new swipe/answer routes too.
    await prisma.chat.update({
      where: { id: chat.id },
      data: { ownerKind: "cloud", ownerDeviceId: null, detachedAt: null },
    });
    await prisma.nativeHandoff.create({
      data: {
        userId: res.user.id,
        deviceId: res.device.id,
        direction: "to_desktop",
        localChatId: "local-handoff-block",
        chatId: chat.id,
        status: "ready",
        idempotencyKey: "idem-merge-active-handoff",
        manifestJson: JSON.stringify({ files: [], totalBytes: 0 }),
        transcriptCipher: "x",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const swipeHandoff = await postSwipe(
      webRequest(`http://localhost/api/chats/${chat.id}/messages/${a1b.id}/swipe`, "POST", auth, {
        direction: -1,
      }),
      params({ chatId: chat.id, messageId: a1b.id }),
    );
    expect(swipeHandoff.status).toBe(409);
    expect(await swipeHandoff.json()).toMatchObject({ code: "handoff_state_conflict" });
    const answerHandoff = await postAnswer(
      webRequest(`http://localhost/api/agent/sessions/${session.id}/answer`, "POST", auth, {
        questionId: question.question.questionId,
        answers: ["A"],
      }),
      params({ sessionId: session.id }),
    );
    expect(answerHandoff.status).toBe(409);
    expect(await answerHandoff.json()).toMatchObject({ code: "handoff_state_conflict" });
    expect(getPendingQuestion(session.id)?.questionId).toBe(question.question.questionId);

    // Hidden staging chats/sessions are excluded from user-facing session routes.
    const staging = await resolveStagingWorkspace({
      userId: res.user.id,
      deviceId: res.device.id,
      localChatId: "local-staging-hidden",
      userKey: ctx.auth.userKey,
    });
    await prisma.agentSession.update({
      where: { id: staging.sessionId },
      data: { status: "thinking" },
    });
    const activeList = await getActiveSessions(
      new Request("http://localhost/api/agent/sessions?active=true", {
        headers: { cookie: auth.cookie },
      }),
    );
    expect(activeList.status).toBe(200);
    const activeJson = (await activeList.json()) as {
      sessions: Array<{ id: string }>;
    };
    expect(activeJson.sessions.some((s) => s.id === staging.sessionId)).toBe(false);

    const stagingSession = await getSession(
      new Request(`http://localhost/api/agent/sessions/${staging.sessionId}`, {
        headers: { cookie: auth.cookie },
      }),
      params({ sessionId: staging.sessionId }),
    );
    expect(stagingSession.status).toBe(404);

    const stagingStop = await postStop(
      webRequest(`http://localhost/api/agent/sessions/${staging.sessionId}/stop`, "POST", auth, {}),
      params({ sessionId: staging.sessionId }),
    );
    expect(stagingStop.status).toBe(409);
    expect(await stagingStop.json()).toMatchObject({ code: "chat_staging" });

    const stagingAnswer = await postAnswer(
      webRequest(`http://localhost/api/agent/sessions/${staging.sessionId}/answer`, "POST", auth, {
        questionId: "q_missing",
        answers: ["A"],
      }),
      params({ sessionId: staging.sessionId }),
    );
    expect(stagingAnswer.status).toBe(409);
    expect(await stagingAnswer.json()).toMatchObject({ code: "chat_staging" });
  });
});

describe("shared agent turn service parity", () => {
  it("web execute allows ask_user + chat session affinity; native execute stays headless", async () => {
    const { res, ctx, bearer } = await loginDevice();
    const auth = await webAuth();

    const webChat = await createChatForUser({
      userId: res.user.id,
      userKey: ctx.auth.userKey,
      model: "test/model",
      webSearchEnabled: false,
    });
    const webSession = await prisma.agentSession.create({
      data: { chatId: webChat.id, userId: res.user.id, status: "idle", workspacePath: "" },
    });

    const webRes = await postExecute(
      webRequest(`http://localhost/api/agent/sessions/${webSession.id}/execute`, "POST", auth, {
        message: "web hello",
      }),
      params({ sessionId: webSession.id }),
    );
    expect(webRes.status).toBe(200);
    const webBody = await webRes.text();
    expect(webBody).toContain("event: done");
    expect(runMock.calls).toHaveLength(1);
    expect(runMock.calls[0]).toMatchObject({
      allowUserQuestions: true,
      providerSessionId: webChat.id,
      userMessage: "web hello",
    });
    const webDetail = await getChatDetailForUser(res.user.id, webChat.id, ctx.auth.userKey);
    expect(webDetail!.messages.map((m) => m.role)).toEqual(["user", "assistant"]);

    const nativeChat = await createChatForUser({
      userId: res.user.id,
      userKey: ctx.auth.userKey,
      model: "test/model",
      webSearchEnabled: false,
    });
    const nativeSession = await prisma.agentSession.create({
      data: { chatId: nativeChat.id, userId: res.user.id, status: "idle", workspacePath: "" },
    });

    const nativeRes = await postNativeExecute(
      nativeRequest(
        `http://localhost/api/native/v1/agent/sessions/${nativeSession.id}/execute`,
        bearer,
        "POST",
        { message: "native hello" },
      ),
      params({ sessionId: nativeSession.id }),
    );
    expect(nativeRes.status).toBe(200);
    const nativeBody = await nativeRes.text();
    expect(nativeBody).toContain("event: done");
    expect(runMock.calls).toHaveLength(2);
    expect(runMock.calls[1]).toMatchObject({
      allowUserQuestions: false,
      providerSessionId: nativeChat.id,
      userMessage: "native hello",
    });

    // Cancellation path releases the claim and keeps web/native SSE behavior.
    runMock.mode = "abort";
    const abortChat = await createChatForUser({
      userId: res.user.id,
      userKey: ctx.auth.userKey,
      model: "test/model",
      webSearchEnabled: false,
    });
    const abortSession = await prisma.agentSession.create({
      data: { chatId: abortChat.id, userId: res.user.id, status: "idle", workspacePath: "" },
    });
    const abortRes = await postExecute(
      webRequest(`http://localhost/api/agent/sessions/${abortSession.id}/execute`, "POST", auth, {
        message: "stop me",
      }),
      params({ sessionId: abortSession.id }),
    );
    const abortBody = await abortRes.text();
    expect(abortBody).toContain("Stopped by user");
    expect(abortBody).toContain("event: done");
    expect(agentSignals.has(abortSession.id)).toBe(false);
    const afterAbort = await prisma.agentSession.findUniqueOrThrow({
      where: { id: abortSession.id },
    });
    expect(afterAbort.status).toBe("idle");
    expect(afterAbort.errorMessage).toBe("Stopped by user");
  });
});

describe("branching + handoff transcript consistency", () => {
  it("keeps only the active branch and resets parent chains/activeLeafId on import", async () => {
    const { res, ctx, bearer } = await loginDevice();
    const auth = await webAuth();

    const chat = await createChatForUser({
      userId: res.user.id,
      userKey: ctx.auth.userKey,
      model: "test/model",
      webSearchEnabled: false,
      title: "Branched handoff",
    });
    const u1 = await appendMessageToChat({
      chatId: chat.id,
      role: "user",
      content: "root",
      userKey: ctx.auth.userKey,
    });
    await appendMessageToChat({
      chatId: chat.id,
      role: "assistant",
      content: "answer 1",
      userKey: ctx.auth.userKey,
    });
    await appendMessageToChat({
      chatId: chat.id,
      role: "user",
      content: "followup",
      userKey: ctx.auth.userKey,
    });
    const a2 = await appendMessageToChat({
      chatId: chat.id,
      role: "assistant",
      content: "answer 2",
      userKey: ctx.auth.userKey,
    });
    const a1b = await appendMessageToChat({
      chatId: chat.id,
      role: "assistant",
      parentId: u1.id,
      content: "hidden sibling",
      userKey: ctx.auth.userKey,
    });

    // Swipe back to the earlier branch; activeLeafId becomes its deepest leaf.
    const swipe = await postSwipe(
      webRequest(`http://localhost/api/chats/${chat.id}/messages/${a1b.id}/swipe`, "POST", auth, {
        direction: -1,
      }),
      params({ chatId: chat.id, messageId: a1b.id }),
    );
    expect(swipe.status).toBe(200);
    expect((await prisma.chat.findUniqueOrThrow({ where: { id: chat.id } })).activeLeafId).toBe(
      a2.id,
    );

    // Native transcript + list preview only expose the active branch.
    const nativeMsgs = await getNativeMessages(
      nativeRequest(`http://localhost/api/native/v1/chats/${chat.id}/messages`, bearer),
      params({ chatId: chat.id }),
    );
    expect(nativeMsgs.status).toBe(200);
    const nativeJson = (await nativeMsgs.json()) as {
      messages: Array<{ content: string }>;
    };
    expect(nativeJson.messages.map((m) => m.content)).toEqual([
      "root",
      "answer 1",
      "followup",
      "answer 2",
    ]);
    const list = await listChatsForUser(res.user.id, ctx.auth.userKey);
    expect(list.chats.find((c) => c.id === chat.id)?.lastMessagePreview).toBe("answer 2");

    // Pulling to desktop exports only the active branch (no hidden sibling).
    const pull = await createNativeHandoff(ctx, {
      direction: "to_desktop",
      localChatId: "local-branch-1",
      existingChatId: chat.id,
      idempotencyKey: "idem-merge-pull-1",
      manifest: { files: [], totalBytes: 0 },
      transcript: { version: 1, messages: [], exportedAt: "2026-12-26T12:00:00.000Z" },
      autoContinue: false,
    });
    expect(pull.existingChat?.transcript.messages.map((m) => m.content)).toEqual([
      "root",
      "answer 1",
      "followup",
      "answer 2",
    ]);
    await commitNativeHandoff(ctx, pull.handoff.id, {});

    // Returning to cloud replaces history with a fresh linear chain.
    const back = await createNativeHandoff(ctx, {
      direction: "to_cloud",
      localChatId: "local-branch-1",
      idempotencyKey: "idem-merge-back-1",
      manifest: { files: [], totalBytes: 0 },
      transcript: makeTranscript("back user", "back answer"),
      autoContinue: false,
    });
    expect(back.handoff.chatId).toBe(chat.id);
    await commitNativeHandoff(ctx, back.handoff.id, {});

    const restoredDetail = await getChatDetailForUser(res.user.id, chat.id, ctx.auth.userKey);
    expect(restoredDetail!.messages.map((m) => m.content)).toEqual([
      "back user",
      "back answer",
    ]);
    const restoredRows = await prisma.message.findMany({
      where: { chatId: chat.id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    expect(restoredRows).toHaveLength(2);
    expect(restoredRows[0]!.parentId).toBeNull();
    expect(restoredRows[1]!.parentId).toBe(restoredRows[0]!.id);
    expect((await prisma.chat.findUniqueOrThrow({ where: { id: chat.id } })).activeLeafId).toBe(
      restoredRows[1]!.id,
    );

    // Promoting a hidden staging chat also discards pre-existing staging rows.
    const staging = await resolveStagingWorkspace({
      userId: res.user.id,
      deviceId: res.device.id,
      localChatId: "local-stage-promote",
      userKey: ctx.auth.userKey,
    });
    await appendMessageToChat({
      chatId: staging.chatId,
      role: "user",
      content: "stale staging row",
      userKey: ctx.auth.userKey,
    });
    const promote = await createNativeHandoff(ctx, {
      direction: "to_cloud",
      localChatId: "local-stage-promote",
      idempotencyKey: "idem-merge-stage-1",
      manifest: { files: [], totalBytes: 0 },
      transcript: makeTranscript("promoted user", "promoted answer"),
      autoContinue: false,
    });
    expect(promote.handoff.chatId).toBe(staging.chatId);
    await commitNativeHandoff(ctx, promote.handoff.id, {});

    const promotedDetail = await getChatDetailForUser(
      res.user.id,
      staging.chatId,
      ctx.auth.userKey,
    );
    expect(promotedDetail!.messages.map((m) => m.content)).toEqual([
      "promoted user",
      "promoted answer",
    ]);
    const promotedRows = await prisma.message.findMany({
      where: { chatId: staging.chatId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    expect(promotedRows).toHaveLength(2);
    expect(promotedRows[0]!.parentId).toBeNull();
    expect(promotedRows[1]!.parentId).toBe(promotedRows[0]!.id);
    expect(
      (await prisma.chat.findUniqueOrThrow({ where: { id: staging.chatId } })).activeLeafId,
    ).toBe(promotedRows[1]!.id);
  });
});
