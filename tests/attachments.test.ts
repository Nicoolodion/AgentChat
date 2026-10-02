import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";

type AttachmentsModule = typeof import("@/lib/attachments");
type CryptoModule = typeof import("@/lib/crypto");

let dataDir: string;
let attachments: AttachmentsModule;
let crypto: CryptoModule;

const USER_ID = "cleanup-user";
const USER_KEY = randomBytes(32);

function userDir(): string {
  return path.join(dataDir, USER_ID);
}

function metaPath(id: string): string {
  return path.join(userDir(), `${id}.meta`);
}

function binPath(id: string): string {
  return path.join(userDir(), `${id}.bin`);
}

async function writeAttachment(id: string, expiresAt: string, opts: { bin?: boolean } = {}) {
  const meta = {
    id,
    userId: USER_ID,
    fileName: `${id}.txt`,
    mimeType: "text/plain",
    size: 7,
    kind: "text",
    createdAt: new Date().toISOString(),
    expiresAt,
  };
  await writeFile(metaPath(id), crypto.encryptString(JSON.stringify(meta), USER_KEY), "utf8");
  if (opts.bin !== false) {
    await writeFile(binPath(id), crypto.encryptBuffer(Buffer.from("payload"), USER_KEY), "utf8");
  }
}

async function exists(p: string): Promise<boolean> {
  return readdir(path.dirname(p))
    .then((names) => names.includes(path.basename(p)))
    .catch(() => false);
}

beforeAll(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), "attachments-test-"));
  process.env.DATA_DIR = dataDir;
  attachments = await import("@/lib/attachments");
  crypto = await import("@/lib/crypto");
  await mkdir(userDir(), { recursive: true });
});

afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe("cleanupExpiredAttachmentsForUser", () => {
  it("deletes both .bin and .meta when expiresAt is in the past", async () => {
    await writeAttachment("expired1", new Date(Date.now() - 60_000).toISOString());

    await attachments.cleanupExpiredAttachmentsForUser(USER_ID, USER_KEY);

    expect(await exists(metaPath("expired1"))).toBe(false);
    expect(await exists(binPath("expired1"))).toBe(false);
  });

  it("keeps attachments whose expiresAt is in the future", async () => {
    await writeAttachment("fresh1", new Date(Date.now() + 60_000).toISOString());

    await attachments.cleanupExpiredAttachmentsForUser(USER_ID, USER_KEY);

    expect(await exists(metaPath("fresh1"))).toBe(true);
    expect(await exists(binPath("fresh1"))).toBe(true);
  });

  it("deletes the meta even when the .bin is already missing", async () => {
    await writeAttachment("expired2", new Date(Date.now() - 60_000).toISOString(), { bin: false });

    await attachments.cleanupExpiredAttachmentsForUser(USER_ID, USER_KEY);

    expect(await exists(metaPath("expired2"))).toBe(false);
  });

  it("skips unreadable metadata instead of deleting it", async () => {
    await writeFile(metaPath("garbage"), "not-an-encrypted-payload", "utf8");

    await attachments.cleanupExpiredAttachmentsForUser(USER_ID, USER_KEY);

    expect(await exists(metaPath("garbage"))).toBe(true);
  });

  it("leaves orphan .bin files that have no metadata", async () => {
    await writeFile(binPath("orphan"), "whatever", "utf8");

    await attachments.cleanupExpiredAttachmentsForUser(USER_ID, USER_KEY);

    expect(await exists(binPath("orphan"))).toBe(true);
  });
});
