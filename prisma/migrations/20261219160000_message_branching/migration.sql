-- Message branching (swipes)
--
-- Messages now form a tree instead of a flat list. `parentId` links a message
-- to the one it follows; messages sharing (parentId, role) are sibling
-- variants (rerolls / edits). `Chat.activeLeafId` names the tip of the branch
-- currently being viewed, so the visible transcript is that leaf's ancestor
-- chain.

-- AlterTable
ALTER TABLE "Chat" ADD COLUMN "activeLeafId" TEXT;

-- AlterTable
ALTER TABLE "Message" ADD COLUMN "parentId" TEXT;

-- CreateIndex
CREATE INDEX "Message_chatId_parentId_idx" ON "Message"("chatId", "parentId");

-- Backfill: turn every existing chat into a single linear branch by chaining
-- each message to its immediate predecessor (createdAt, then id as a stable
-- tiebreaker).
WITH ordered AS (
  SELECT
    "id",
    LAG("id") OVER (
      PARTITION BY "chatId"
      ORDER BY "createdAt" ASC, "id" ASC
    ) AS "prevId"
  FROM "Message"
)
UPDATE "Message"
SET "parentId" = (
  SELECT ordered."prevId"
  FROM ordered
  WHERE ordered."id" = "Message"."id"
)
WHERE "parentId" IS NULL
  AND EXISTS (
    SELECT 1
    FROM ordered
    WHERE ordered."id" = "Message"."id"
      AND ordered."prevId" IS NOT NULL
  );

-- Point every chat at its newest message so existing conversations keep
-- rendering exactly as they did before branching.
UPDATE "Chat"
SET "activeLeafId" = (
  SELECT m."id"
  FROM "Message" m
  WHERE m."chatId" = "Chat"."id"
  ORDER BY m."createdAt" DESC, m."id" DESC
  LIMIT 1
);
