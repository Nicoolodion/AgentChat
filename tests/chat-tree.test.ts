import { describe, expect, it } from "vitest";

import {
  buildActivePath,
  collectSubtreeIds,
  deepestLeafId,
  findSibling,
  variantInfoByMessageId,
  type ChatTreeRow,
} from "@/lib/chat-tree";

function row(
  id: string,
  parentId: string | null,
  role: string,
  seconds: number,
): ChatTreeRow {
  return {
    id,
    parentId,
    role,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString(),
  };
}

/**
 * base:
 *   u1 → a1 → u2 → a2
 * reroll a1:
 *   u1 → a1'
 * reroll u2 (edit):
 *   u1 → a1 → u2'
 */
function tree(): ChatTreeRow[] {
  return [
    row("u1", null, "user", 0),
    row("a1", "u1", "assistant", 1),
    row("u2", "a1", "user", 2),
    row("a2", "u2", "assistant", 3),
    row("a1b", "u1", "assistant", 4),
    row("u2b", "a1", "user", 5),
    row("a2b", "u2b", "assistant", 6),
  ];
}

describe("buildActivePath", () => {
  it("treats link-less rows as a flat linear conversation", () => {
    const flat = [row("a", null, "user", 0), row("b", null, "assistant", 1)];
    expect(buildActivePath(flat, null).map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("returns the ancestor chain of the active leaf", () => {
    expect(buildActivePath(tree(), "a1").map((r) => r.id)).toEqual(["u1", "a1"]);
    expect(buildActivePath(tree(), "a2").map((r) => r.id)).toEqual(["u1", "a1", "u2", "a2"]);
    expect(buildActivePath(tree(), "a1b").map((r) => r.id)).toEqual(["u1", "a1b"]);
  });

  it("falls back to the newest message when the leaf is unknown", () => {
    expect(buildActivePath(tree(), "missing").map((r) => r.id)).toEqual([
      "u1",
      "a1",
      "u2b",
      "a2b",
    ]);
  });

  it("never reports swipes for a link-less (pre-migration) transcript", () => {
    const flat = [
      row("a", null, "user", 0),
      row("b", null, "assistant", 1),
      row("c", null, "user", 2),
    ];
    expect(variantInfoByMessageId(flat).size).toBe(0);
    expect(findSibling(flat, "a", 1)).toBeNull();
  });
});

describe("variantInfoByMessageId", () => {
  it("reports index/count for sibling assistant and user variants", () => {
    const info = variantInfoByMessageId(tree());
    expect(info.get("a1")).toEqual({ index: 1, count: 2 });
    expect(info.get("a1b")).toEqual({ index: 2, count: 2 });
    expect(info.get("u2")).toEqual({ index: 1, count: 2 });
    expect(info.get("u2b")).toEqual({ index: 2, count: 2 });
    // Unique messages have no swipe metadata.
    expect(info.get("u1")).toBeUndefined();
    expect(info.get("a2")).toBeUndefined();
  });
});

describe("findSibling", () => {
  it("walks assistant and user sibling groups", () => {
    expect(findSibling(tree(), "a1", 1)?.id).toBe("a1b");
    expect(findSibling(tree(), "a1b", -1)?.id).toBe("a1");
    expect(findSibling(tree(), "a1b", 1)).toBeNull();
    expect(findSibling(tree(), "u2", 1)?.id).toBe("u2b");
  });
});

describe("deepestLeafId", () => {
  it("follows the newest descendants so a branch's follow-ups come back", () => {
    // Switching back to a1 restores the branch the user last grew (a2b).
    expect(deepestLeafId(tree(), "a1")).toBe("a2b");
    // The rerolled sibling a1b has no children yet.
    expect(deepestLeafId(tree(), "a1b")).toBe("a1b");
    expect(deepestLeafId(tree(), "a2")).toBe("a2");
  });
});

describe("collectSubtreeIds", () => {
  it("collects every descendant of a message", () => {
    expect([...collectSubtreeIds(tree(), "a1")].sort()).toEqual(
      ["u2", "a2", "u2b", "a2b"].sort(),
    );
    expect(collectSubtreeIds(tree(), "a2").size).toBe(0);
  });
});
