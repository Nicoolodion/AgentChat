import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

const MIGRATIONS_DIR = join(process.cwd(), "prisma/migrations");
const LATEST = "20261226120000_add_native_desktop";

const dirs = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const tempDbs: string[] = [];

function makeDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "native-migration-"));
  const dbPath = join(dir, "test.db");
  tempDbs.push(dir);
  return dbPath;
}

function applyMigration(db: DatabaseSync, dir: string): void {
  const sql = readFileSync(join(MIGRATIONS_DIR, dir, "migration.sql"), "utf8");
  db.exec(sql);
}

afterEach(() => {
  for (const dir of tempDbs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("native desktop migration", () => {
  it("is the latest migration and applies cleanly on a fresh database", () => {
    expect(dirs[dirs.length - 1]).toBe(LATEST);
    const db = new DatabaseSync(makeDbPath());
    for (const dir of dirs) applyMigration(db, dir);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name);
    for (const table of [
      "NativeDevice",
      "NativeToken",
      "NativeChatLink",
      "NativeHandoff",
      "NativeCloudTask",
      "NativeEvent",
      "NativeUsageDaily",
      "NativeUsageEvent",
    ]) {
      expect(tables).toContain(table);
    }
    db.close();
  });

  it("upgrades an existing database preserving chat/message data and setting defaults", () => {
    const db = new DatabaseSync(makeDbPath());
    const before = dirs.filter((d) => d !== LATEST);
    for (const dir of before) applyMigration(db, dir);

    db.exec(`
      INSERT INTO "User" ("id", "username", "passwordHash", "keyDerivationSalt", "wrappedUserKey", "isSystem", "createdAt", "updatedAt")
      VALUES ('u1', 'alice', 'hash', 'salt', 'wrapped', 0, 1000, 1000);
      INSERT INTO "Chat" ("id", "userId", "encryptedTitle", "model", "webSearchEnabled", "agentModeLocked", "activeLeafId", "createdAt", "updatedAt")
      VALUES ('c1', 'u1', 'enc', 'm', 1, 1, 'm3', 1000, 1000);
      INSERT INTO "Message" ("id", "chatId", "role", "encryptedContent", "parentId", "createdAt")
      VALUES ('m1', 'c1', 'user', 'hello', NULL, 1000);
      INSERT INTO "Message" ("id", "chatId", "role", "encryptedContent", "parentId", "createdAt")
      VALUES ('m2a', 'c1', 'assistant', 'old answer', 'm1', 2000);
      INSERT INTO "Message" ("id", "chatId", "role", "encryptedContent", "parentId", "createdAt")
      VALUES ('m2b', 'c1', 'assistant', 'new answer', 'm1', 3000);
      INSERT INTO "Message" ("id", "chatId", "role", "encryptedContent", "parentId", "createdAt")
      VALUES ('m3', 'c1', 'user', 'next', 'm2b', 4000);
    `);

    applyMigration(db, LATEST);

    const row = db.prepare('SELECT * FROM "Chat" WHERE "id" = ?').get("c1") as Record<
      string,
      unknown
    >;
    expect(row).toMatchObject({
      id: "c1",
      userId: "u1",
      encryptedTitle: "enc",
      model: "m",
      webSearchEnabled: 1,
      agentModeLocked: 1,
      // Upstream branching tree (active leaf + sibling parent links) survives
      // the native-desktop Chat table rebuild.
      activeLeafId: "m3",
      nativeStaging: 0,
      ownerKind: "cloud",
      ownerDeviceId: null,
      detachedAt: null,
      clientOrigin: null,
    });
    const message = db.prepare('SELECT * FROM "Message" WHERE "id" = ?').get("m1");
    expect(message).toBeTruthy();
    const branches = db
      .prepare('SELECT "id", "parentId", "role" FROM "Message" WHERE "chatId" = ? ORDER BY "id"')
      .all("c1") as Array<{ id: string; parentId: string | null; role: string }>;
    expect(branches).toEqual([
      { id: "m1", parentId: null, role: "user" },
      { id: "m2a", parentId: "m1", role: "assistant" },
      { id: "m2b", parentId: "m1", role: "assistant" },
      { id: "m3", parentId: "m2b", role: "user" },
    ]);

    // New hidden staging chat can be created and linked uniquely per device+localChat.
    db.exec(`
      INSERT INTO "NativeDevice" ("id", "userId", "installId", "name", "platform", "appVersion")
      VALUES ('d1', 'u1', 'install-12345678', 'Laptop', 'linux', '0.1.0');
    `);
    db.exec(`
      INSERT INTO "Chat" ("id", "userId", "encryptedTitle", "model", "nativeStaging", "clientOrigin", "updatedAt")
      VALUES ('c2', 'u1', 'enc2', 'm', 1, 'native_staging', 1000);
      INSERT INTO "NativeChatLink" ("id", "userId", "deviceId", "localChatId", "chatId", "kind", "updatedAt")
      VALUES ('l1', 'u1', 'd1', 'local-1', 'c2', 'staging', 1000);
    `);
    expect(() =>
      db
        .prepare(
          `INSERT INTO "NativeChatLink" ("id", "userId", "deviceId", "localChatId", "chatId", "kind", "updatedAt")
           VALUES ('l2', 'u1', 'd1', 'local-1', 'c1', 'staging', 1000)`,
        )
        .run(),
    ).toThrow();
    db.close();
  });

  it("cascades native rows when the user is deleted and keeps token hashes unique", () => {
    const db = new DatabaseSync(makeDbPath());
    db.exec("PRAGMA foreign_keys = ON");
    for (const dir of dirs) applyMigration(db, dir);

    db.exec(`
      INSERT INTO "User" ("id", "username", "passwordHash", "keyDerivationSalt", "wrappedUserKey", "isSystem", "createdAt", "updatedAt")
      VALUES ('u1', 'alice', 'hash', 'salt', 'wrapped', 0, 1000, 1000);
      INSERT INTO "NativeDevice" ("id", "userId", "installId", "name", "platform", "appVersion")
      VALUES ('d1', 'u1', 'install-12345678', 'Laptop', 'linux', '0.1.0');
      INSERT INTO "NativeToken" ("id", "userId", "deviceId", "accessTokenHash", "refreshTokenHash", "wrappedUserKeyCipher", "accessExpiresAt", "refreshExpiresAt")
      VALUES ('t1', 'u1', 'd1', 'ah1', 'rh1', 'cipher', 999999, 999999);
      INSERT INTO "NativeHandoff" ("id", "userId", "deviceId", "direction", "localChatId", "idempotencyKey", "manifestJson", "transcriptCipher", "leaseExpiresAt", "expiresAt")
      VALUES ('h1', 'u1', 'd1', 'to_cloud', 'local-1', 'idem-1', '{}', 'cipher', 999999, 999999);
      INSERT INTO "NativeCloudTask" ("id", "userId", "deviceId", "parentLocalChatId")
      VALUES ('ct1', 'u1', 'd1', 'local-1');
      INSERT INTO "NativeEvent" ("userId", "deviceId", "type", "payloadCipher", "expiresAt")
      VALUES ('u1', 'd1', 'cloud_task.completed', 'cipher', 999999);
      INSERT INTO "NativeUsageDaily" ("userId", "dayKey", "updatedAt") VALUES ('u1', '2026-12-26', 1000);
      INSERT INTO "NativeUsageEvent" ("id", "userId", "deviceId", "model", "kind") VALUES ('ue1', 'u1', 'd1', 'm', 'chat');
    `);

    // Duplicate access token hash is rejected.
    expect(() =>
      db
        .prepare(
          `INSERT INTO "NativeToken" ("id", "userId", "deviceId", "accessTokenHash", "refreshTokenHash", "wrappedUserKeyCipher", "accessExpiresAt", "refreshExpiresAt")
           VALUES ('t2', 'u1', 'd1', 'ah1', 'rh2', 'cipher', 999999, 999999)`,
        )
        .run(),
    ).toThrow();

    // Duplicate idempotency key on the same device is rejected.
    expect(() =>
      db
        .prepare(
          `INSERT INTO "NativeHandoff" ("id", "userId", "deviceId", "direction", "localChatId", "idempotencyKey", "manifestJson", "transcriptCipher", "leaseExpiresAt", "expiresAt")
           VALUES ('h2', 'u1', 'd1', 'to_cloud', 'local-2', 'idem-1', '{}', 'cipher', 999999, 999999)`,
        )
        .run(),
    ).toThrow();

    db.exec(`DELETE FROM "User" WHERE "id" = 'u1'`);

    for (const table of [
      "NativeDevice",
      "NativeToken",
      "NativeHandoff",
      "NativeCloudTask",
      "NativeEvent",
      "NativeUsageDaily",
      "NativeUsageEvent",
    ]) {
      const count = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number };
      expect(count.n, table).toBe(0);
    }
    db.close();
  });
});
