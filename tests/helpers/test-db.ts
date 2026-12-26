import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const MIGRATIONS_DIR = join(process.cwd(), "prisma/migrations");

/**
 * Create an isolated SQLite database with every Prisma migration applied.
 * Call before any Prisma access in the test file, then point DATABASE_URL at
 * `url` (the Prisma client connects lazily on first property access).
 */
export function createTestDatabase(): { url: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "agentchat-test-db-"));
  const dbPath = join(dir, "test.db");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON");
  const dirs = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const migration of dirs) {
    const sql = readFileSync(join(MIGRATIONS_DIR, migration, "migration.sql"), "utf8");
    db.exec(sql);
  }
  db.close();
  return {
    url: `file:${dbPath}`,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
