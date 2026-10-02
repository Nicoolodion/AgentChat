import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Each agent session gets its own subdir under AGENT_WORKSPACE_DIR. These tests
// point that root at a throwaway temp dir (set before the module import, since
// workspace.ts resolves it at module load) and assert that containment is
// enforced against the SESSION dir, not the global root.
let root: string;
let symlinkOk = false;
let resolveHostWorkspaceFile: (sessionId: string, filePath: string) => string;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "agent-ws-test-"));
  process.env.AGENT_WORKSPACE_DIR = root;
  mkdirSync(path.join(root, "s1", "output"), { recursive: true });
  mkdirSync(path.join(root, "s2"), { recursive: true });
  writeFileSync(path.join(root, "s2", "secret.txt"), "top secret");
  // A junction is a directory symlink that Node can create on Windows without
  // elevation; skip the symlink case if the platform/FS rejects it.
  try {
    symlinkSync(path.join(root, "s2"), path.join(root, "s1", "link"), "junction");
    symlinkOk = true;
  } catch {
    symlinkOk = false;
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  vi.resetModules();
  const mod = await import("@/lib/agent/workspace");
  resolveHostWorkspaceFile = mod.resolveHostWorkspaceFile;
});

describe("resolveWithinWorkspace containment", () => {
  it("resolves a normal path inside the session dir", () => {
    const p = resolveHostWorkspaceFile("s1", "output/new.txt");
    expect(p.replace(/\\/g, "/")).toBe(
      path.join(root, "s1", "output", "new.txt").replace(/\\/g, "/"),
    );
  });

  it("allows a not-yet-created path inside the session dir", () => {
    const p = resolveHostWorkspaceFile("s1", "output/missing/deep.bin");
    expect(p.replace(/\\/g, "/")).toBe(
      path.join(root, "s1", "output", "missing", "deep.bin").replace(/\\/g, "/"),
    );
  });

  it("rejects ../<sibling-session>/file traversal", () => {
    expect(() => resolveHostWorkspaceFile("s1", "../s2/secret.txt")).toThrow(
      /Path traversal/,
    );
  });

  it("rejects a symlink that escapes the session dir", () => {
    if (!symlinkOk) return;
    expect(() => resolveHostWorkspaceFile("s1", "link/secret.txt")).toThrow(
      /Path traversal/,
    );
  });
});
