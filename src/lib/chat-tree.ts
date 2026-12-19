/**
 * Pure helpers for the branched conversation tree.
 *
 * A chat is a tree of messages linked by `parentId`. Messages that share the
 * same `(parentId, role)` are sibling variants (swipes): rerolling an
 * assistant response creates a new sibling assistant, editing a user message
 * creates a new sibling user message. `Chat.activeLeafId` names the tip of the
 * branch the user is looking at, so the visible transcript is the ancestor
 * chain from that leaf back to the root.
 *
 * These helpers are deliberately database-free so they can be unit tested and
 * reused from both server routes and the store.
 */

export type ChatTreeRow = {
  id: string;
  parentId: string | null;
  role: string;
  createdAt: Date | string;
};

export type VariantInfo = {
  /** 1-based position among siblings. */
  index: number;
  /** Total number of siblings (including this one). */
  count: number;
};

function timeOf(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

/** Stable chronological ordering: createdAt, then id as a tiebreaker. */
export function compareChatRows(a: ChatTreeRow, b: ChatTreeRow): number {
  const diff = timeOf(a.createdAt) - timeOf(b.createdAt);
  if (diff !== 0) return diff;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

function sortedCopy<T extends ChatTreeRow>(rows: T[]): T[] {
  return [...rows].sort(compareChatRows);
}

/**
 * Build the visible transcript: the ancestor chain of `leafId` (inclusive),
 * root first. When `leafId` is missing/unknown, falls back to the newest
 * message so a legacy row still renders. When none of the rows are linked yet
 * (pre-migration data), treats the list as a flat linear conversation.
 */
export function buildActivePath<T extends ChatTreeRow>(
  rows: T[],
  leafId: string | null | undefined,
): T[] {
  if (rows.length === 0) return [];

  // Unmigrated / link-less data: preserve the old flat behavior.
  if (!rows.some((r) => r.parentId !== null)) {
    return sortedCopy(rows);
  }

  const byId = new Map(rows.map((r) => [r.id, r] as const));
  let leaf = leafId ? byId.get(leafId) : undefined;
  if (!leaf) {
    const sorted = sortedCopy(rows);
    leaf = sorted[sorted.length - 1];
  }
  if (!leaf) return [];

  const path: T[] = [];
  const seen = new Set<string>();
  let cursor: T | undefined = leaf;
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    path.push(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  path.reverse();
  return path;
}

/** Group key for sibling variants: same parent + same role. */
function siblingKey(row: ChatTreeRow): string {
  return `${row.role}\u0000${row.parentId ?? ""}`;
}

/**
 * Map message id → { index, count } for every message that is part of a
 * multi-variant sibling group. Single variants are omitted (no swipe UI).
 */
export function variantInfoByMessageId(
  rows: ChatTreeRow[],
): Map<string, VariantInfo> {
  // Pre-migration / link-less data is a single flat conversation, not a set of
  // root-level siblings — never advertise swipe controls for it.
  if (!rows.some((r) => r.parentId !== null)) return new Map();

  const groups = new Map<string, ChatTreeRow[]>();
  for (const row of rows) {
    const key = siblingKey(row);
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }

  const out = new Map<string, VariantInfo>();
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    list.sort(compareChatRows);
    for (let i = 0; i < list.length; i++) {
      out.set(list[i]!.id, { index: i + 1, count: list.length });
    }
  }
  return out;
}

/**
 * Return the sibling variant `direction` steps away from `messageId`
 * (-1 = previous, +1 = next), or null when there is no such sibling.
 */
export function findSibling<T extends ChatTreeRow>(
  rows: T[],
  messageId: string,
  direction: -1 | 1,
): T | null {
  if (!rows.some((r) => r.parentId !== null)) return null;
  const target = rows.find((r) => r.id === messageId);
  if (!target) return null;
  const key = siblingKey(target);
  const group = rows.filter((r) => siblingKey(r) === key).sort(compareChatRows);
  const index = group.findIndex((r) => r.id === messageId);
  if (index === -1) return null;
  return group[index + direction] ?? null;
}

/**
 * Walk down the newest-child chain starting at `startId` and return the tip.
 * Used when switching to an older variant so its previously-visible follow-up
 * messages come back (the requirement: going back to the previous swipe
 * restores the messages that were hidden when the branch was created).
 */
export function deepestLeafId(
  rows: ChatTreeRow[],
  startId: string,
): string | null {
  const childrenByParent = new Map<string, ChatTreeRow[]>();
  for (const row of rows) {
    if (!row.parentId) continue;
    const list = childrenByParent.get(row.parentId);
    if (list) list.push(row);
    else childrenByParent.set(row.parentId, [row]);
  }
  for (const list of childrenByParent.values()) list.sort(compareChatRows);

  const seen = new Set<string>();
  let cursor: ChatTreeRow | undefined = rows.find((r) => r.id === startId);
  if (!cursor) return null;
  while (!seen.has(cursor.id)) {
    seen.add(cursor.id);
    const children = childrenByParent.get(cursor.id);
    if (!children || children.length === 0) break;
    // Newest child is the branch the user last grew.
    cursor = children[children.length - 1]!;
  }
  return cursor.id;
}

/** All descendant ids of `rootId` (excluding the root itself). */
export function collectSubtreeIds(rows: ChatTreeRow[], rootId: string): Set<string> {
  const childrenByParent = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.parentId) continue;
    const list = childrenByParent.get(row.parentId);
    if (list) list.push(row.id);
    else childrenByParent.set(row.parentId, [row.id]);
  }
  const out = new Set<string>();
  const stack = [...(childrenByParent.get(rootId) ?? [])];
  while (stack.length) {
    const id = stack.pop()!;
    if (out.has(id)) continue;
    out.add(id);
    for (const child of childrenByParent.get(id) ?? []) stack.push(child);
  }
  return out;
}
