// Load the app's .env before any test module imports code that reads
// process.env at import time (e.g. src/lib/env.ts, which zod-parses the
// environment and fails hard when APP_ENCRYPTION_KEY / SESSION_ENCRYPTION_KEY
// are missing or invalid). Vitest does not load .env on its own.
//
// The checked-in .env carries deployment values (a /app data dir + the
// well-known bad encryption key placeholders) that fail the env schema's
// validation, so we override the encryption keys with fresh random values and
// point DATABASE_URL at a throwaway sqlite file. The schema requires a valid
// base64 32-byte key and the prisma lazy proxy never connects during tests.
import { randomBytes } from "node:crypto";
import { config } from "dotenv";

config();

const randomKey = () => randomBytes(32).toString("base64");
process.env.APP_ENCRYPTION_KEY = randomKey();
process.env.SESSION_ENCRYPTION_KEY = randomKey();
process.env.DATABASE_URL = process.env.DATABASE_URL || "file:./test.db";
