-- CreateTable
CREATE TABLE "FilespaceVault" (
    "userId" TEXT NOT NULL PRIMARY KEY,
    "publicKey" TEXT NOT NULL,
    "encryptedPrivateKey" TEXT NOT NULL,
    "kdfSalt" TEXT NOT NULL,
    "kdfIterations" INTEGER NOT NULL DEFAULT 600000,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "FilespaceVault_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "FilespaceWorkspace" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "creatorId" TEXT NOT NULL,
    "encryptedMetadata" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "FilespaceWorkspace_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "FilespaceMember" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'member',
    "wrappedWorkspaceKey" TEXT NOT NULL,
    "ephemeralPublicKey" TEXT NOT NULL,
    "keyIv" TEXT NOT NULL,
    "joinedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FilespaceMember_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "FilespaceWorkspace" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "FilespaceMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "FilespaceInvite" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspaceId" TEXT NOT NULL,
    "invitedById" TEXT NOT NULL,
    "invitedUserId" TEXT NOT NULL,
    "encryptedWorkspaceKey" TEXT NOT NULL,
    "kdfSalt" TEXT NOT NULL,
    "kdfIterations" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATETIME NOT NULL,
    CONSTRAINT "FilespaceInvite_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "FilespaceWorkspace" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "FilespaceInvite_invitedById_fkey" FOREIGN KEY ("invitedById") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "FilespaceInvite_invitedUserId_fkey" FOREIGN KEY ("invitedUserId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "FilespaceEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspaceId" TEXT NOT NULL,
    "parentId" TEXT,
    "kind" TEXT NOT NULL,
    "encryptedMetadata" TEXT NOT NULL,
    "encryptedFileKey" TEXT,
    "size" INTEGER NOT NULL DEFAULT 0,
    "currentVersion" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT NOT NULL,
    "updatedById" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "deletedAt" DATETIME,
    "deletedById" TEXT,
    CONSTRAINT "FilespaceEntry_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "FilespaceWorkspace" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "FilespaceEntry_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "FilespaceEntry" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "FilespaceEntryVersion" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "entryId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "encryptedFileKey" TEXT NOT NULL,
    "storagePath" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FilespaceEntryVersion_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "FilespaceEntry" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "FilespaceEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspaceId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "entryId" TEXT,
    "encryptedMessage" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FilespaceEvent_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "FilespaceWorkspace" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "FilespaceWorkspace_creatorId_idx" ON "FilespaceWorkspace"("creatorId");

-- CreateIndex
CREATE INDEX "FilespaceMember_userId_idx" ON "FilespaceMember"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "FilespaceMember_workspaceId_userId_key" ON "FilespaceMember"("workspaceId", "userId");

-- CreateIndex
CREATE INDEX "FilespaceInvite_invitedUserId_idx" ON "FilespaceInvite"("invitedUserId");

-- CreateIndex
CREATE UNIQUE INDEX "FilespaceInvite_workspaceId_invitedUserId_key" ON "FilespaceInvite"("workspaceId", "invitedUserId");

-- CreateIndex
CREATE INDEX "FilespaceEntry_workspaceId_parentId_deletedAt_idx" ON "FilespaceEntry"("workspaceId", "parentId", "deletedAt");

-- CreateIndex
CREATE INDEX "FilespaceEntry_workspaceId_deletedAt_idx" ON "FilespaceEntry"("workspaceId", "deletedAt");

-- CreateIndex
CREATE INDEX "FilespaceEntryVersion_entryId_idx" ON "FilespaceEntryVersion"("entryId");

-- CreateIndex
CREATE UNIQUE INDEX "FilespaceEntryVersion_entryId_version_key" ON "FilespaceEntryVersion"("entryId", "version");

-- CreateIndex
CREATE INDEX "FilespaceEvent_workspaceId_createdAt_idx" ON "FilespaceEvent"("workspaceId", "createdAt");

