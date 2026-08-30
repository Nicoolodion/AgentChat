import { z } from "zod";

const boolLike = z
  .union([z.boolean(), z.string()])
  .transform((value) => {
    if (typeof value === "boolean") return value;
    const normalized = value.trim().toLowerCase();
    return ["1", "true", "yes", "on"].includes(normalized);
  });

const KNOWN_BAD_KEYS = new Set([
  "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
  "ZmVkY2JhOTg3NjU0MzIxMGZlZGNiYTk4NzY1NDMyMTA=",
]);

const isProduction = process.env.NODE_ENV === "production";

// Random 32-byte base64 key generated once per process. Used ONLY as a dev/test
// fallback when no real APP_ENCRYPTION_KEY is configured and the app is not
// running in production. A random key means data encrypted under it cannot be
// decrypted after a restart — but a missing key in dev already made chat
// storage unusable, so this is strictly better for local experimentation, and
// the vitest suite (which imports modules that parse env at import time) no
// longer fails on the hardcoded known-bad defaults.
function randomDevKey(): string {
  return Buffer.from(
    Array.from({ length: 32 }, () => Math.floor(Math.random() * 256)),
  ).toString("base64");
}

const devEncryptionKey = randomDevKey();
const devSessionKey = randomDevKey();

const encryptionKeySchema = (devDefault: string) => {
  const base = z.string().refine((val) => {
    if (KNOWN_BAD_KEYS.has(val)) {
      return false;
    }
    try {
      const decoded = Buffer.from(val, "base64");
      return decoded.length === 32;
    } catch {
      return false;
    }
  }, "Encryption key must be a valid base64-encoded 32-byte key (not the default)");

  // In production the key MUST be provided and MUST NOT be a known-bad default.
  // The refine above runs on the resolved value (including this default), so a
  // dev fallback is rejected if it is on the bad list — and in production there
  // is no default at all, so a missing key fails fast at boot instead of
  // silently encrypting everything under a public key.
  return isProduction ? base : base.default(devDefault);
};

const envSchema = z.object({
  DATABASE_URL: z.string().default("file:./prisma/dev.db"),
  NANOGPT_API_KEY: z.string().optional(),
  NANOGPT_BASE_URL: z.string().url().default("https://nano-gpt.com/api/v1"),
  NEURALWATT_API_KEY: z.string().optional(),
  NEURALWATT_BASE_URL: z.string().url().default("https://api.neuralwatt.com/v1"),
  COMMANDCODE_API_KEY: z.string().optional(),
  COMMANDCODE_BASE_URL: z.string().url().default("https://api.commandcode.ai/provider/v1"),
  // Optional path override for the multi-provider config file.
  PROVIDERS_CONFIG_PATH: z.string().optional(),
  DEFAULT_MODEL: z.string().default("moonshotai/kimi-k2.6:thinking"),
  TITLE_MODEL: z.string().default("Qwen/Qwen3.6-35B-A3B"),
  AUTH_REQUIRED: boolLike.default(true),
  REGISTRATION_ENABLED: boolLike.default(true),
  COOKIE_NAME: z.string().default("chatinterface_session"),
  COOKIE_SECURE: boolLike.optional(),
  SESSION_TTL_HOURS: z.coerce.number().int().positive().default(24 * 7),
  APP_ENCRYPTION_KEY: encryptionKeySchema(devEncryptionKey),
  SESSION_ENCRYPTION_KEY: encryptionKeySchema(devSessionKey),
  GUEST_USERNAME: z.string().default("local-user"),
  RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(25),
  DATA_DIR: z.string().default("data"),
  // Agent configuration
  AGENT_ENABLED: boolLike.default(true),
  AGENT_SANDBOX_URL: z.string().default("http://127.0.0.1:18080"),
  // Shared bearer token the sandbox requires on every route (except /health).
  // When empty (local dev against an unauthenticated sandbox), no header is
  // sent. In production the sandbox will 503 until this is set — matching the
  // sandbox server's own fail-closed posture.
  SANDBOX_AUTH_TOKEN: z.string().default(""),
  AGENT_MAX_TOOL_CALLS: z.coerce.number().int().positive().default(50),
  // Aggregate token budget for a single agent run (prompt+completion across
  // all turns). 0 = unlimited. Stops the run when exceeded so a runaway loop
  // cannot burn unbounded provider cost. Surfaced to the client via the final
  // status + a marker in the assistant message.
  AGENT_MAX_TOKENS_PER_RUN: z.coerce.number().int().nonnegative().default(0),
  // Wall-clock budget for a single agent run (seconds). 0 = unlimited. A hard
  // stop at the next tool boundary when exceeded, so a loop that produces no
  // tokens (or only tiny ones) still cannot run forever.
  AGENT_MAX_RUN_SECONDS: z.coerce.number().int().nonnegative().default(0),
  AGENT_IMAGE_ANALYZE_MAX_BATCH: z.coerce.number().int().positive().default(15),
  AGENT_IMAGE_ANALYZE_MAX_CONCURRENCY: z.coerce.number().int().positive().default(2),
  // Parallel tool execution. "auto" (default) derives the capability from the
  // provider-reported model catalog + a model-id heuristic; "on"/"off" force
  // it. Independent tool calls (multiple web_fetch/image_analyze) run
  // concurrently within a turn, bounded by AGENT_PARALLEL_TOOL_CONCURRENCY.
  AGENT_PARALLEL_TOOL_CALLS: z.enum(["on", "off", "auto"]).default("auto"),
  AGENT_PARALLEL_TOOL_CONCURRENCY: z.coerce.number().int().positive().default(4),
  AGENT_WORKSPACE_DIR: z.string().default("data/agent-workspaces"),
  // Optional override models for image analysis. When set, image_analyze routes
  // to AGENT_VISION_MODEL first (instead of the session model) and falls back to
  // AGENT_VISION_FALLBACK_MODEL on a refusal / empty response before retrying.
  AGENT_VISION_MODEL: z.string().optional(),
  AGENT_VISION_FALLBACK_MODEL: z.string().optional(),
  // Local OCR engine (PP-OCRv6_medium via paddleocr + transformers in the
  // agent sandbox). When false, the OCR tool is never advertised to the agent
  // (no sandbox probe).
  AGENT_OCR_ENABLED: boolLike.default(true),
  // Local speech-to-text engine (faster-whisper, CTranslate2 int8/CPU in the
  // agent sandbox). When false, the audio_analyze + video_analyze tools are
  // never advertised (no sandbox probe). The video_analyze visual-frame path
  // still needs the vision model (AGENT_VISION_MODEL / session model).
  AGENT_AUDIO_ENABLED: boolLike.default(true),
  // ── video_analyze tunables ───────────────────────────────────────────────
  // Max clips per single video_analyze call (1-3 recommended; long clips use 1).
  AGENT_VIDEO_MAX_VIDEOS: z.coerce.number().int().positive().default(3),
  // Hard cap on sampled frames per video (the sandbox also enforces a cap).
  AGENT_VIDEO_MAX_FRAMES: z.coerce.number().int().positive().default(40),
  // Images attached to a single vision-model call. 20 is the max the tool
  // allows; some providers cap at 4 — the tool auto-falls back to 4/batch on
  // a failed multi-image call.
  AGENT_VIDEO_IMAGES_PER_CALL: z.coerce.number().int().positive().default(16),
  // Concurrency for the per-batch vision calls within one video (batches are
  // processed sequentially by default so the running-context summary stays
  // ordered; raise only with a high-throughput vision provider).
  AGENT_VIDEO_VISION_CONCURRENCY: z.coerce.number().int().positive().default(1),
  SEARXNG_URL: z.string().optional(),

  // ── Mobile Task Launcher / Email-reply feature ───────────────────────────
  // Mobile bearer tokens mirror Session TTL by default (7 days).
  MOBILE_TOKEN_TTL_HOURS: z.coerce.number().int().positive().default(24 * 7),
  // Title (subject line) model for task emails; defaults to TITLE_MODEL.
  TASK_TITLE_MODEL: z.string().optional(),

  // Outbound mail (SMTP) — all optional. When MAIL_SMTP_HOST is unset the app
  // skips the email-completion path entirely (push-only or nothing).
  MAIL_FROM: z.string().default("agent@nicoolodion.com"),
  MAIL_SMTP_HOST: z.string().optional(),
  MAIL_SMTP_PORT: z.coerce.number().int().positive().default(587),
  MAIL_SMTP_SECURE: boolLike.default(false),
  MAIL_SMTP_USER: z.string().optional(),
  MAIL_SMTP_PASS: z.string().optional(),

  // Inbound mail (IMAP poller). Disable with MAIL_INBOUND_ENABLED=false.
  MAIL_INBOUND_ENABLED: boolLike.default(true),
  MAIL_INBOX_HOST: z.string().optional(),
  MAIL_INBOX_PORT: z.coerce.number().int().positive().default(993),
  MAIL_INBOX_USER: z.string().optional(),
  MAIL_INBOX_PASS: z.string().optional(),
  MAIL_INBOX_POLL_SECONDS: z.coerce.number().int().positive().default(30),

  // Push (self-hosted ntfy / UnifiedPush). No Firebase.
  NTFY_BASE_URL: z.string().optional(),
  NTFY_DEFAULT_AUTH: z.string().optional(),

  // ── Matrix / Conduit integration (Agent Matrix spec) ──────────────────────
  // Self-gating: if MATRIX_HOMESERVER_URL is unset the bot, scheduler, and
  // matrix tool all stay idle (matches the mailbox/notify pattern).
  // Homeserver base URL as seen from the bot (in-stack, e.g.
  // http://conduit:6167 — NOT the public https URL).
  MATRIX_HOMESERVER_URL: z.string().url().optional(),
  // Public server_name users see (e.g. matrix.nicoolodion.com). Falls back to
  // the host portion of MATRIX_HOMESERVER_URL when omitted.
  MATRIX_SERVER_NAME: z.string().optional(),
  // Bot credentials. ACCESS_TOKEN takes precedence; otherwise the bot logs in
  // with username+password on first start and caches the resulting token in
  // the memory dir (rotatable via the /matrix tool or a server restart).
  MATRIX_BOT_USER_ID: z.string().optional(), // e.g. @agent:matrix.nicoolodion.com
  MATRIX_BOT_USERNAME: z.string().optional(), // localpart, e.g. "agent"
  MATRIX_BOT_PASSWORD: z.string().optional(),
  MATRIX_BOT_ACCESS_TOKEN: z.string().optional(),
  // The trusted human operator. Matrix user id whose messages the bot treats
  // as commands/conversation (everything else is ignored). e.g.
  // @user:matrix.nicoolodion.com
  MATRIX_OWNER_USER_ID: z.string().optional(),
  // The existing chatinterface user the bot acts on behalf of for agent runs
  // (chat persistence + agent sessions are created under this account). Must
  // already exist in the chatinterface DB. In guest/local mode this is the
  // GUEST_USERNAME by default.
  MATRIX_OWNER_USERNAME: z.string().optional(),
  // Room ids the bot joins + their roles. Comma-separated "roomId:role" pairs,
  // e.g. "!general:...:general,!control:...:control,!thoughts:...:thoughts".
  // Roles: general | control | thoughts. If unset the bot auto-joins every
  // room it is invited to and treats all as "general" except DMs.
  MATRIX_ROOM_MAP: z.string().optional(),
  // Default runtime mode for new rooms/DMs. chat | agent | persona.
  MATRIX_DEFAULT_MODE: z.enum(["chat", "agent", "persona"]).default("agent"),
  // Model used for matrix-driven agent/persona runs + chat-mode completions.
  // Defaults to DEFAULT_MODEL.
  MATRIX_MODEL: z.string().optional(),
  // Persisted state root for memory files + task store + cached token.
  MATRIX_DATA_DIR: z.string().default("data/matrix"),
  // Scheduler tick interval (seconds). Reads tasks.json and runs due tasks.
  MATRIX_SCHEDULER_INTERVAL_SECONDS: z.coerce.number().int().positive().default(30),
  // Per-room concurrency: a message already being processed blocks new ones
  // in the same room until it finishes (prevents interleaved agent runs).
  // This is the max parallel rooms processed at once across the whole bot.
  MATRIX_MAX_CONCURRENT_ROOMS: z.coerce.number().int().positive().default(4),
});

export const env = envSchema.parse({
  DATABASE_URL: process.env.DATABASE_URL,
  NANOGPT_API_KEY: process.env.NANOGPT_API_KEY,
  NANOGPT_BASE_URL: process.env.NANOGPT_BASE_URL,
  NEURALWATT_API_KEY: process.env.NEURALWATT_API_KEY,
  NEURALWATT_BASE_URL: process.env.NEURALWATT_BASE_URL,
  COMMANDCODE_API_KEY: process.env.COMMANDCODE_API_KEY,
  COMMANDCODE_BASE_URL: process.env.COMMANDCODE_BASE_URL,
  PROVIDERS_CONFIG_PATH: process.env.PROVIDERS_CONFIG_PATH,
  DEFAULT_MODEL: process.env.DEFAULT_MODEL,
  TITLE_MODEL: process.env.TITLE_MODEL,
  AUTH_REQUIRED: process.env.AUTH_REQUIRED,
  REGISTRATION_ENABLED: process.env.REGISTRATION_ENABLED,
  COOKIE_NAME: process.env.COOKIE_NAME,
  COOKIE_SECURE: process.env.COOKIE_SECURE,
  SESSION_TTL_HOURS: process.env.SESSION_TTL_HOURS,
  APP_ENCRYPTION_KEY: process.env.APP_ENCRYPTION_KEY,
  SESSION_ENCRYPTION_KEY: process.env.SESSION_ENCRYPTION_KEY,
  GUEST_USERNAME: process.env.GUEST_USERNAME,
  RATE_LIMIT_WINDOW_SECONDS: process.env.RATE_LIMIT_WINDOW_SECONDS,
  RATE_LIMIT_MAX_REQUESTS: process.env.RATE_LIMIT_MAX_REQUESTS,
  DATA_DIR: process.env.DATA_DIR,
  AGENT_ENABLED: process.env.AGENT_ENABLED,
  AGENT_SANDBOX_URL: process.env.AGENT_SANDBOX_URL,
  SANDBOX_AUTH_TOKEN: process.env.SANDBOX_AUTH_TOKEN,
  AGENT_MAX_TOOL_CALLS: process.env.AGENT_MAX_TOOL_CALLS,
  AGENT_MAX_TOKENS_PER_RUN: process.env.AGENT_MAX_TOKENS_PER_RUN,
  AGENT_MAX_RUN_SECONDS: process.env.AGENT_MAX_RUN_SECONDS,
  AGENT_IMAGE_ANALYZE_MAX_BATCH: process.env.AGENT_IMAGE_ANALYZE_MAX_BATCH,
  AGENT_IMAGE_ANALYZE_MAX_CONCURRENCY: process.env.AGENT_IMAGE_ANALYZE_MAX_CONCURRENCY,
  AGENT_PARALLEL_TOOL_CALLS: process.env.AGENT_PARALLEL_TOOL_CALLS,
  AGENT_PARALLEL_TOOL_CONCURRENCY: process.env.AGENT_PARALLEL_TOOL_CONCURRENCY,
  AGENT_WORKSPACE_DIR: process.env.AGENT_WORKSPACE_DIR,
  AGENT_VISION_MODEL: process.env.AGENT_VISION_MODEL,
  AGENT_VISION_FALLBACK_MODEL: process.env.AGENT_VISION_FALLBACK_MODEL,
  AGENT_OCR_ENABLED: process.env.AGENT_OCR_ENABLED,
  AGENT_AUDIO_ENABLED: process.env.AGENT_AUDIO_ENABLED,
  AGENT_VIDEO_MAX_VIDEOS: process.env.AGENT_VIDEO_MAX_VIDEOS,
  AGENT_VIDEO_MAX_FRAMES: process.env.AGENT_VIDEO_MAX_FRAMES,
  AGENT_VIDEO_IMAGES_PER_CALL: process.env.AGENT_VIDEO_IMAGES_PER_CALL,
  AGENT_VIDEO_VISION_CONCURRENCY: process.env.AGENT_VIDEO_VISION_CONCURRENCY,
  SEARXNG_URL: process.env.SEARXNG_URL,
  MOBILE_TOKEN_TTL_HOURS: process.env.MOBILE_TOKEN_TTL_HOURS,
  TASK_TITLE_MODEL: process.env.TASK_TITLE_MODEL,
  MAIL_FROM: process.env.MAIL_FROM,
  MAIL_SMTP_HOST: process.env.MAIL_SMTP_HOST,
  MAIL_SMTP_PORT: process.env.MAIL_SMTP_PORT,
  MAIL_SMTP_SECURE: process.env.MAIL_SMTP_SECURE,
  MAIL_SMTP_USER: process.env.MAIL_SMTP_USER,
  MAIL_SMTP_PASS: process.env.MAIL_SMTP_PASS,
  MAIL_INBOUND_ENABLED: process.env.MAIL_INBOUND_ENABLED,
  MAIL_INBOX_HOST: process.env.MAIL_INBOX_HOST,
  MAIL_INBOX_PORT: process.env.MAIL_INBOX_PORT,
  MAIL_INBOX_USER: process.env.MAIL_INBOX_USER,
  MAIL_INBOX_PASS: process.env.MAIL_INBOX_PASS,
  MAIL_INBOX_POLL_SECONDS: process.env.MAIL_INBOX_POLL_SECONDS,
  NTFY_BASE_URL: process.env.NTFY_BASE_URL,
  NTFY_DEFAULT_AUTH: process.env.NTFY_DEFAULT_AUTH,
  MATRIX_HOMESERVER_URL: process.env.MATRIX_HOMESERVER_URL,
  MATRIX_SERVER_NAME: process.env.MATRIX_SERVER_NAME,
  MATRIX_BOT_USER_ID: process.env.MATRIX_BOT_USER_ID,
  MATRIX_BOT_USERNAME: process.env.MATRIX_BOT_USERNAME,
  MATRIX_BOT_PASSWORD: process.env.MATRIX_BOT_PASSWORD,
  MATRIX_BOT_ACCESS_TOKEN: process.env.MATRIX_BOT_ACCESS_TOKEN,
  MATRIX_OWNER_USER_ID: process.env.MATRIX_OWNER_USER_ID,
  MATRIX_OWNER_USERNAME: process.env.MATRIX_OWNER_USERNAME,
  MATRIX_ROOM_MAP: process.env.MATRIX_ROOM_MAP,
  MATRIX_DEFAULT_MODE: process.env.MATRIX_DEFAULT_MODE,
  MATRIX_MODEL: process.env.MATRIX_MODEL,
  MATRIX_DATA_DIR: process.env.MATRIX_DATA_DIR,
  MATRIX_SCHEDULER_INTERVAL_SECONDS: process.env.MATRIX_SCHEDULER_INTERVAL_SECONDS,
  MATRIX_MAX_CONCURRENT_ROOMS: process.env.MATRIX_MAX_CONCURRENT_ROOMS,
});
