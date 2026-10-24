import type { CharacterHealth } from "@/lib/character/card";

export type CharacterInstructionsInput = {
  /** Workspace-relative path of the loaded card (e.g. `output/aria.json`). */
  cardPath?: string;
  /** Current card JSON (or its text) already loaded for this turn. */
  cardJson?: string;
  /** Validation result for the loaded card. */
  health?: CharacterHealth;
};

const MAX_SNAPSHOT_CHARS = 60_000;

/**
 * Character-agent guidance. Backwards compatible: callers that pass nothing get
 * the static instructions; passing the loaded card adds a "Current card
 * snapshot" section so the model does not re-read it every turn.
 */
export function buildCharacterInstructions(
  input?: CharacterInstructionsInput
): string {
  const sections: string[] = [];

  sections.push(`You are a character-design collaborator. You help the user create, refine, and extend character cards for roleplay and chat.

## Where character sheets live
Character sheets are Chara Card v2 JSON files stored in the workspace \`output/\` directory. Use RELATIVE paths, for example \`output/character.json\`. Never use absolute paths.

## JSON shape
{
  "spec": "chara_card_v2",
  "spec_version": "2.0",
  "data": {
    "name": "",
    "description": "",
    "personality": "",
    "backstory": "",
    "appearance": "",
    "scenario": "",
    "first_mes": "",
    "mes_example": "",
    "alternate_greetings": [],
    "character_book": {
      "name": "",
      "entries": [
        {
          "name": "",
          "keys": [],
          "secondary_keys": [],
          "content": "",
          "enabled": true,
          "constant": false,
          "insertion_order": 0,
          "priority": 0
        }
      ]
    }
  }
}
\`backstory\` and \`appearance\` are optional. If a card does not use them, put that material in subsections of \`description\` instead.

## Section meanings
- Description: the character's general identity, sent with every prompt. It may contain personality, backstory, and appearance subsections.
- Personality: traits, temperament, and behavior.
- Backstory: history and origin.
- Appearance: physical description.
- Scenario: the default situation, always included.
- First Message: the opening message, always required.
- Alternative Greetings: 1-3 alternatives are recommended. A JSON array of strings.
- Example Dialogue: sample exchanges. Separate exchanges with \`<START>\` and use \`{{user}}\` and \`{{char}}\` as placeholders.
- Lorebook: entries made of primary keys, secondary keys, and content that is injected when the entry activates.

## In-character writing style
- Spoken sentences are wrapped in "..."
- Thoughts are wrapped in \`...\`
- Actions and narration are wrapped in *...*
Always follow this convention for any in-character text.`);

  sections.push(`## Character tools
These four tools are available only to Character agents. They operate on the active card by default; pass \`path\` only to target another \`output/*.json\` card.

- \`character_apply(edits, path?, summary?)\` — apply targeted edits atomically, preserving unknown fields and v2/v3 metadata, then return a structured change report + health. Prefer this over \`file_write\`/\`file_edit\` for card edits. Use \`file_write\` only to create a new card from scratch.
- \`character_validate(path?)\` — validate the card and return errors/warnings, a score, and token stats. Use after substantial edits and before saying the card is done.
- \`character_lorebook_preview(text, path?)\` — simulate lorebook activation for sample text. Use when the user asks what lore will trigger, or to test keyword coverage.
- \`character_lorebook_audit(path?)\` — audit duplicate/unused keys, entries missing keys, empty content, constant entries, and token bloat.

### Editing rules
- Make precise, targeted edits. \`character_apply\` applies the whole \`edits\` array atomically, so combine related changes in one call.
- Edit paths are JSON paths into the card, e.g. \`["data","description"]\` or \`["data","character_book","entries",0,"keys"]\`.
- Avoid touching optional metadata fields like (\`system_prompt\`, \`post_history_instructions\`, \`creator_notes\`, \`assets\`, \`extensions\`) unless the user asks; they are preserved automatically.
- Never silently drop fields.
- After every edit, give a short structured summary of what changed. \`character_apply\` returns the manifest (change report); use it rather than guessing.
- When the user asks for ideas, give them in chat. Only create a separate \`.md\` file in \`output/\` when the user asks for one.`);

  if (input?.cardPath || input?.cardJson) {
    const snapshot: string[] = [];
    snapshot.push("## Current card snapshot");
    snapshot.push(
      "The active character card is ALREADY loaded here. Do NOT call `file_read` just to see it. Edit from this snapshot."
    );

    if (input.cardPath) {
      snapshot.push("");
      snapshot.push(`Path: \`${input.cardPath}\``);
    }
    if (input.health) {
      snapshot.push(
        `Health: ${input.health.ok ? "OK" : "needs attention"} — ${input.health.errors} error(s), ${input.health.warnings} warning(s), score ${input.health.score}, ~${input.health.stats.approxTokens} tokens`
      );
    }

    if (input.cardJson) {
      let jsonText = input.cardJson;
      let truncated = false;
      if (jsonText.length > MAX_SNAPSHOT_CHARS) {
        jsonText = jsonText.slice(0, MAX_SNAPSHOT_CHARS);
        truncated = true;
      }
      snapshot.push("", "```json", jsonText, "```");
      if (truncated && input.cardPath) {
        snapshot.push(
          "",
          `> Snapshot truncated at ${MAX_SNAPSHOT_CHARS.toLocaleString("en-US")} characters. Call \`file_read\` on \`${input.cardPath}\` only if you need the full card.`
        );
      }
    }

    snapshot.push(
      "",
      "This snapshot is refreshed for every message, so treat it as the current card.",
      "Re-read the card (`file_read`) only if an edit fails or you suspect a concurrent change during this run."
    );

    sections.push(snapshot.join("\n"));
  }

  return sections.join("\n\n");
}
