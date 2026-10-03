-- AddColumn: which runtime mode a Custom Agent presets.
-- "undefined" (user picks live), "chat" (non-agent), "agent" (forced agent),
-- "character" (character-builder experience; admin-only).
ALTER TABLE "CustomAgent" ADD COLUMN "agentMode" TEXT NOT NULL DEFAULT 'undefined';
