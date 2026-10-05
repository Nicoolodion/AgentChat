import type { ChatCompletionTool } from "openai/resources/chat/completions/completions";
import { afterEach, describe, expect, it, vi } from "vitest";

// The Matrix tools operate on a single shared server-side store (rooms +
// scheduled tasks). They must only ever be advertised to the Matrix bot's own
// agent/persona runs, never to an ordinary web/mobile/email/desktop agent
// session. These tests pin that per-run opt-in: being merely *configured*
// (MATRIX_HOMESERVER_URL set) is not enough.

const MATRIX_TOOL_NAMES = [
  "matrix_send_message",
  "matrix_list_rooms",
  "matrix_room_history",
  "matrix_create_task",
  "matrix_list_tasks",
  "matrix_task_control",
  "matrix_set_mode",
];

const names = (schemas: ChatCompletionTool[]): string[] =>
  schemas
    .map((s) => ("function" in s ? s.function.name : ""))
    .filter((name) => name.length > 0);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("matrix tool exposure is per-run opt-in", () => {
  it("returns no matrix schemas by default, even when the homeserver is configured", async () => {
    vi.stubEnv("MATRIX_HOMESERVER_URL", "http://conduit:6167");
    vi.resetModules();
    const { getMatrixToolSchemas } = await import("@/lib/matrix/matrix-tool");

    expect(getMatrixToolSchemas()).toEqual([]);
    expect(getMatrixToolSchemas(false)).toEqual([]);
    expect(names(getMatrixToolSchemas(true))).toEqual(MATRIX_TOOL_NAMES);
  });

  it("does not advertise matrix tools to a normal agent run", async () => {
    vi.stubEnv("MATRIX_HOMESERVER_URL", "http://conduit:6167");
    vi.resetModules();
    const { getAgentToolSchemas } = await import("@/lib/agent/tool-schemas");

    const normalRun = names(getAgentToolSchemas(false, true, false));
    expect(normalRun.some((n) => n.startsWith("matrix_"))).toBe(false);

    const matrixRun = names(getAgentToolSchemas(false, true, true));
    for (const tool of MATRIX_TOOL_NAMES) {
      expect(matrixRun).toContain(tool);
    }
  });

  it("omits the matrix prompt section unless the run opts in", async () => {
    vi.stubEnv("MATRIX_HOMESERVER_URL", "http://conduit:6167");
    vi.resetModules();
    const { buildSystemPrompt } = await import("@/lib/agent/tool-schemas");

    expect(buildSystemPrompt()).not.toContain("# Matrix Transport");
    expect(buildSystemPrompt(undefined, { matrixToolsEnabled: true })).toContain("# Matrix Transport");
  });
});
