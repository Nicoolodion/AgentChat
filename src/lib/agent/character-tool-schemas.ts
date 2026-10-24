import type { ChatCompletionTool } from "openai/resources/chat/completions/completions";

/**
 * Character-only agent tools. These operate on the private Character card in the
 * session workspace (`output/*.json`) and are advertised ONLY for Character
 * agents (`characterToolsEnabled === true`); ordinary agent sessions never see
 * them.
 */
export const CHARACTER_TOOL_SCHEMAS: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "character_validate",
      description:
        "Validate the active Character card (or a named output/*.json card). Returns errors/warnings, a score, and token stats. Only available to Character agents.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              "Optional card path relative to the workspace (e.g. 'output/aria.json'). Defaults to the active Character card.",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "character_lorebook_preview",
      description:
        "Simulate lorebook activation for sample text. Returns activated entries, matched keys, insertion order, and the combined injected text. Only available to Character agents.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              "Optional card path relative to the workspace (e.g. 'output/aria.json'). Defaults to the active Character card.",
          },
          text: {
            type: "string",
            description:
              "Sample conversation/context text to test against the lorebook (max 20,000 chars).",
          },
        },
        required: ["text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "character_lorebook_audit",
      description:
        "Audit the lorebook for duplicate keys, entries missing keys, empty content, constant entries, and token cost. Only available to Character agents.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              "Optional card path relative to the workspace (e.g. 'output/aria.json'). Defaults to the active Character card.",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "character_apply",
      description:
        "Apply targeted edits to the active Character card atomically, preserving unknown fields/v2/v3 metadata. Prefer this over file_write/file_edit for card edits. Returns a structured change report + health. Only available to Character agents.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              "Optional card path relative to the workspace (e.g. 'output/aria.json'). Defaults to the active Character card.",
          },
          edits: {
            type: "array",
            description:
              "Ordered edits applied atomically in one write. Each edit is one of: set (path + value), insert (path + index + value), remove (path + index), replace (full card object).",
            items: {
              type: "object",
              properties: {
                op: {
                  type: "string",
                  enum: ["set", "insert", "remove", "replace"],
                  description: "Edit operation.",
                },
                path: {
                  type: "array",
                  description:
                    "JSON path to the target, e.g. ['data','description'] or ['data','character_book','entries',0,'keys'].",
                  items: {
                    anyOf: [{ type: "string" }, { type: "number" }],
                  },
                },
                index: {
                  type: "number",
                  description:
                    "Array index for insert/remove (0-based). Not used by set/replace.",
                },
                value: {
                  description:
                    "Value for set/insert. May be a string, number, boolean, array, object, or null.",
                },
                card: {
                  type: "object",
                  description:
                    "Complete replacement card for op=replace. Use only when the user explicitly asks to start over.",
                  additionalProperties: true,
                },
              },
              required: ["op"],
            },
          },
          summary: {
            type: "string",
            description:
              "Optional one-line description of the intent; echoed back in the tool output.",
          },
        },
        required: ["edits"],
      },
    },
  },
];

/** Character tools for the current run. Callers gate the call on character mode. */
export function getCharacterToolSchemas(): ChatCompletionTool[] {
  return CHARACTER_TOOL_SCHEMAS;
}
