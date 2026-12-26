-- CreateTable
CREATE TABLE "NativeDevice" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "installId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "appVersion" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" DATETIME,
    CONSTRAINT "NativeDevice_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NativeToken" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "accessTokenHash" TEXT NOT NULL,
    "refreshTokenHash" TEXT NOT NULL,
    "wrappedUserKeyCipher" TEXT NOT NULL,
    "accessExpiresAt" DATETIME NOT NULL,
    "refreshExpiresAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" DATETIME,
    "rotatedFromId" TEXT,
    CONSTRAINT "NativeToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeToken_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "NativeDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NativeChatLink" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "localChatId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'staging',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "NativeChatLink_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeChatLink_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "NativeDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeChatLink_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "Chat" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NativeHandoff" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "localChatId" TEXT NOT NULL,
    "chatId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'preparing',
    "idempotencyKey" TEXT NOT NULL,
    "manifestJson" TEXT NOT NULL,
    "transcriptCipher" TEXT NOT NULL,
    "resumeInstructionCipher" TEXT,
    "autoContinue" BOOLEAN NOT NULL DEFAULT false,
    "totalBytes" INTEGER NOT NULL DEFAULT 0,
    "fileCount" INTEGER NOT NULL DEFAULT 0,
    "transferStateJson" TEXT,
    "snapshotCipher" TEXT,
    "encryptedTitle" TEXT,
    "model" TEXT,
    "error" TEXT,
    "leaseExpiresAt" DATETIME NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" DATETIME,
    CONSTRAINT "NativeHandoff_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeHandoff_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "NativeDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeHandoff_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "Chat" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NativeCloudTask" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "parentLocalChatId" TEXT NOT NULL,
    "cloudChatId" TEXT,
    "mobileTaskId" TEXT,
    "encryptedTitle" TEXT,
    "wakeOnComplete" BOOLEAN NOT NULL DEFAULT true,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" DATETIME,
    "completedAt" DATETIME,
    "errorMessage" TEXT,
    "wakeDeliveredAt" DATETIME,
    CONSTRAINT "NativeCloudTask_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeCloudTask_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "NativeDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeCloudTask_cloudChatId_fkey" FOREIGN KEY ("cloudChatId") REFERENCES "Chat" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NativeEvent" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "payloadCipher" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATETIME NOT NULL,
    CONSTRAINT "NativeEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeEvent_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "NativeDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NativeUsageDaily" (
    "userId" TEXT NOT NULL,
    "dayKey" TEXT NOT NULL,
    "promptTokens" INTEGER NOT NULL DEFAULT 0,
    "completionTokens" INTEGER NOT NULL DEFAULT 0,
    "requestCount" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" DATETIME NOT NULL,

    PRIMARY KEY ("userId", "dayKey"),
    CONSTRAINT "NativeUsageDaily_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NativeUsageEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "promptTokens" INTEGER NOT NULL DEFAULT 0,
    "completionTokens" INTEGER NOT NULL DEFAULT 0,
    "cachedTokens" INTEGER NOT NULL DEFAULT 0,
    "latencyMs" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "NativeUsageEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "NativeUsageEvent_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "NativeDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Chat" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "encryptedTitle" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "webSearchEnabled" BOOLEAN NOT NULL DEFAULT false,
    "agentModeLocked" BOOLEAN,
    "customAgentId" TEXT,
    "activeLeafId" TEXT,
    "nativeStaging" BOOLEAN NOT NULL DEFAULT false,
    "ownerKind" TEXT NOT NULL DEFAULT 'cloud',
    "ownerDeviceId" TEXT,
    "detachedAt" DATETIME,
    "clientOrigin" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Chat_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Chat_ownerDeviceId_fkey" FOREIGN KEY ("ownerDeviceId") REFERENCES "NativeDevice" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Chat" ("agentModeLocked", "createdAt", "customAgentId", "encryptedTitle", "id", "model", "updatedAt", "userId", "webSearchEnabled", "activeLeafId") SELECT "agentModeLocked", "createdAt", "customAgentId", "encryptedTitle", "id", "model", "updatedAt", "userId", "webSearchEnabled", "activeLeafId" FROM "Chat";
DROP TABLE "Chat";
ALTER TABLE "new_Chat" RENAME TO "Chat";
CREATE INDEX "Chat_userId_updatedAt_idx" ON "Chat"("userId", "updatedAt");
CREATE INDEX "Chat_ownerDeviceId_idx" ON "Chat"("ownerDeviceId");
CREATE INDEX "Chat_nativeStaging_idx" ON "Chat"("nativeStaging");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "NativeDevice_userId_idx" ON "NativeDevice"("userId");

-- CreateIndex
CREATE INDEX "NativeDevice_revokedAt_idx" ON "NativeDevice"("revokedAt");

-- CreateIndex
CREATE UNIQUE INDEX "NativeDevice_userId_installId_key" ON "NativeDevice"("userId", "installId");

-- CreateIndex
CREATE UNIQUE INDEX "NativeToken_accessTokenHash_key" ON "NativeToken"("accessTokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "NativeToken_refreshTokenHash_key" ON "NativeToken"("refreshTokenHash");

-- CreateIndex
CREATE INDEX "NativeToken_userId_idx" ON "NativeToken"("userId");

-- CreateIndex
CREATE INDEX "NativeToken_deviceId_idx" ON "NativeToken"("deviceId");

-- CreateIndex
CREATE INDEX "NativeToken_accessExpiresAt_idx" ON "NativeToken"("accessExpiresAt");

-- CreateIndex
CREATE INDEX "NativeToken_refreshExpiresAt_idx" ON "NativeToken"("refreshExpiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "NativeChatLink_chatId_key" ON "NativeChatLink"("chatId");

-- CreateIndex
CREATE INDEX "NativeChatLink_userId_idx" ON "NativeChatLink"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "NativeChatLink_deviceId_localChatId_kind_key" ON "NativeChatLink"("deviceId", "localChatId", "kind");

-- CreateIndex
CREATE INDEX "NativeHandoff_deviceId_status_idx" ON "NativeHandoff"("deviceId", "status");

-- CreateIndex
CREATE INDEX "NativeHandoff_userId_createdAt_idx" ON "NativeHandoff"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "NativeHandoff_expiresAt_idx" ON "NativeHandoff"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "NativeHandoff_deviceId_idempotencyKey_key" ON "NativeHandoff"("deviceId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "NativeCloudTask_mobileTaskId_key" ON "NativeCloudTask"("mobileTaskId");

-- CreateIndex
CREATE INDEX "NativeCloudTask_deviceId_status_idx" ON "NativeCloudTask"("deviceId", "status");

-- CreateIndex
CREATE INDEX "NativeCloudTask_userId_status_idx" ON "NativeCloudTask"("userId", "status");

-- CreateIndex
CREATE INDEX "NativeCloudTask_parentLocalChatId_idx" ON "NativeCloudTask"("parentLocalChatId");

-- CreateIndex
CREATE INDEX "NativeCloudTask_createdAt_idx" ON "NativeCloudTask"("createdAt");

-- CreateIndex
CREATE INDEX "NativeEvent_deviceId_id_idx" ON "NativeEvent"("deviceId", "id");

-- CreateIndex
CREATE INDEX "NativeEvent_expiresAt_idx" ON "NativeEvent"("expiresAt");

-- CreateIndex
CREATE INDEX "NativeUsageDaily_dayKey_idx" ON "NativeUsageDaily"("dayKey");

-- CreateIndex
CREATE INDEX "NativeUsageEvent_deviceId_createdAt_idx" ON "NativeUsageEvent"("deviceId", "createdAt");

-- CreateIndex
CREATE INDEX "NativeUsageEvent_userId_createdAt_idx" ON "NativeUsageEvent"("userId", "createdAt");

