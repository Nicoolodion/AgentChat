<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

## Deployment (do not run your own local-docker build path)

Production images are built by GitHub Actions and published to GHCR; the
production `docker-compose.yml` references prebuilt images only (no `build:`
keys). When changing container-related files, keep this in sync:

- Build inputs: `Dockerfile` (app), `docker-sandbox/Dockerfile.base` (sandbox
  base: apt/pip/Playwright/.NET installs + baked OCR/Whisper model caches + the
  LFS PP-OCRv6 safetensors), `docker-sandbox/Dockerfile` (thin sandbox: `FROM`
  the base, then `app/lib` + `app/scripts` + entrypoint), `deploy/Dockerfile`
  (webhook receiver). CI builds `linux/amd64` and tags `latest` plus the commit
  SHA.
- Image names: `ghcr.io/nicoolodion/agentchat`, `…-agent`, `…-agent-base`
  (sandbox dependency), `…-webhook`. If you rename a service/image, update
  `.github/workflows/build-and-deploy.yml` AND the `image:` fields in
  `docker-compose.yml` together.
- CI only builds what changed (job `changes`): `app` = anything outside
  `docker-sandbox/` + `deploy/` + `.github/`; `sandbox-base` =
  `docker-sandbox/Dockerfile.base` or `docker-sandbox/app/models/**`; `sandbox` =
  `docker-sandbox/**` (and always when the base was rebuilt, so the new base
  ships); `webhook` = `deploy/**`. `workflow_dispatch` has a `force_build_all`
  input. Keep those path prefixes in sync when adding sandbox inputs.
- Cache: per-image `type=gha` scopes for app/sandbox/webhook; the multi-GB base
  uses a GHCR registry cache (`…-agent-base:buildcache`, no 10 GB/repo cap —
  sharing one GHA cache is what made the base rebuild cold every run).
  `provenance: false` everywhere so an unchanged rebuild stays digest-stable
  (deploy.sh depends on that to detect "no update").
- Do NOT re-add `build:` to `docker-compose.yml` for production. Local
  building is still available via dev compose files / `npm run dev`.
- The deploy step is a POST to the `deploy-webhook` container through the user's
  reverse proxy (no inbound SSH). `deploy/deploy.sh` runs
  `docker compose up -d --no-deps app agent-sandbox`, so compose pulls per
  `pull_policy: always` and recreates ONLY services whose image or compose config
  actually changed (an app-only commit no longer re-pulls/restarts the sandbox
  and its running agent sessions). It health-checks only recreated services and
  rolls back by re-tagging the previous image. It never recreates itself — that
  would kill its own HTTP response. Webhook image updates are manual:
    docker compose --profile full pull deploy-webhook
    docker compose --profile full up -d --no-deps --force-recreate deploy-webhook
- `.env` is gitignored and never overwritten by deploys; env changes are still
  applied by hand on the host. `HOST_DEPLOY_PATH` and `WEBHOOK_SECRET` must be
  set in `.env` (matched by the `WEBHOOK_SECRET` GitHub secret).

Workflow: `.github/workflows/build-and-deploy.yml` (change detection -> build +
push what changed -> POST to webhook on push to `master` or manual dispatch).

## Message branching / swipes

Messages are a **tree**, not a flat list. `Message.parentId` links each message
to the turn it follows, and `Chat.activeLeafId` names the tip of the branch the
user is viewing; the visible transcript is that leaf's ancestor chain.
Messages sharing `(parentId, role)` are sibling variants:

- **Reroll** (`POST /api/chats/:chatId/messages` with `rerollMessageId`) streams
  a new assistant variant under the *same* parent user message. It never
  overwrites/deletes the old answer, so nothing after it is lost — the branch's
  follow-up messages are simply not on the active path.
- **Edit** (`branchFromUserMessageId`) writes a new user sibling under the edited
  message's parent and answers it. The old wording + answer stay reachable.
- **Swipe** (`POST /api/chats/:chatId/messages/:messageId/swipe`) switches to a
  sibling and sets `activeLeafId` to the sibling's newest descendant
  (`deepestLeafId`), which is what makes a previous branch's later messages
  reappear. The UI renders `‹ n/total ›` at the bottom of any message with
  siblings.
- Pure helpers live in `src/lib/chat-tree.ts` (`buildActivePath`,
  `variantInfoByMessageId`, `findSibling`, `deepestLeafId`). `chat-store.ts`
  decrypts only the active path and builds model context by walking the active
  chain, not by decrypting every stored message.
- The migration `20261219160000_message_branching` backfills a linear parent
  chain for existing chats and points `activeLeafId` at their newest message, so
  old chats behave exactly as before (single variant).

## Mobile Task Launcher / Email-reply (new)

A "Task" is a headless `AgentSession` run launched from the mobile app, the
`/m` web route, or an email reply. The same orchestrator runs it (no second
engine); the headless launcher (`src/lib/tasks/`) calls `runAgentExecution`
with a noop `sendEvent`. Completion dispatches an email (SMTP) + a ntfy push.

New compose service: `ntfy` (upstream image `binwiederhier/ntfy:latest`,
profile `["full"]`). Config at `deploy/ntfy.yml`, persisted at
`./data/ntfy`. Exposed behind your reverse proxy at e.g.
`ntfy.nicoolodion.com`. No custom build / no `build-and-deploy.yml` change.

New env (all optional — app degrades gracefully when unset):
`MAIL_*` (SMTP out), `MAIL_INBOX_*` (IMAP in), `NTFY_BASE_URL` /
`NTFY_DEFAULT_AUTH` (push), `MOBILE_TOKEN_TTL_HOURS`, `PUBLIC_BASE_URL`.
`TASK_TITLE_MODEL` moved to the admin model settings. Documented in
`.env.example`. The IMAP poller is
self-gating (`MAIL_INBOUND_ENABLED=false` → idle). Both the notify
dispatcher and the IMAP poller start in `src/instrumentation.ts`.

Mobile bearer auth mirrors the cookie-`Session` pattern exactly (token hash
at rest, `wrappedUserKeyCipher` decryptable only with
`SESSION_ENCRYPTION_KEY`). Mobile routes do NOT use CSRF (bearer, not cookies)
and run under the existing `rate-limit.ts` with a tighter per-token + per-IP
ceiling.

Android app lives in `android-app/`; signed release APK built by
`.github/workflows/android-release.yml` on `mobile-v*` tags (separate from
the app/sandbox/webhook matrix build).

## Model selection & provider routing

Models are served by a **generic multi-provider registry**
(`src/lib/providers/`) over OpenAI chat-completions and Anthropic Messages
endpoints. Providers are
configured in **`data/providers.json`** (gitignored, hot-reloadable — no
restart needed) and are managed from the **admin panel** at `/settings`
(Providers tab). There are no provider env seeds anymore — `NANOGPT_*`,
`NEURALWATT_*`, `COMMANDCODE_*` were removed and must be migrated into the
provider list (the provider entries support `apiKeyEnv` when a key must stay
in the environment).

```json
{
  "providers": [
    {
      "id": "commandcode",
      "displayName": "CommandCode",
      "baseUrl": "https://api.commandcode.ai/provider/v1",
      "apiKeyEnv": "COMMANDCODE_API_KEY",
      "prefix": "cmd:",
      "headers": { "x-cmd-zdr": "1" }
    }
  ]
}
```

- **Routing is prefix-based.** A model id prefixed with a provider's `prefix`
  (e.g. `cmd:deepseek/deepseek-v4-flash`) routes to that provider; the prefix
  is stripped before the API call. At most one provider may omit `prefix` —
  it owns **bare ids** and is the "default namespace". When exactly one
  provider is active, it is the default namespace even if it has a prefix
  (bare ids auto-prefixed) — so an operator running solely on Neuralwatt can
  set `DEFAULT_MODEL=kimi-k2.7-code-flex` without the prefix.
- **`type` is optional.** Unknown/omitted type = plain OpenAI-compatible
  (that's all CommandCode needs). Known types opt into quirks:
  `nanogpt` → `:online` web-search suffix + `?detailed=true` catalog;
  `neuralwatt` → energy metrics (`chunk.energy`), sentinel reasoning splitter,
  `metadata.pricing` catalog.
- **Session affinity (`x-session-id`).** Every completion/title/vision request
  carries `x-session-id: <conversation id>` (`src/lib/providers/session.ts`).
  CommandCode's Provider API requires a session ID from 2026-12-23; the chat id
  is reused for every turn/reroll/continuation in a conversation (agent runs
  fall back to the AgentSession id, Matrix non-agent uses the room id). The
  header is set per request, so the cached SDK clients are unaffected.
- **`headers`** are sent with every request. The seeded `commandcode` provider
  enables **`x-cmd-zdr: 1` (zero data retention) by default**; when a model has
  no ZDR-capable upstream the provider answers 422 `cmd_zdr_no_providers` and
  the completion layer automatically retries once without the header — ZDR is
  used when possible, not mandated (the chat UI shows `ZDR unavailable` in the
  message meta line when that happens). `apiKeyEnv` reads the key from an
  env var instead of putting it in the JSON file.
- **`adminOnly: true`** (per provider, toggled in the Providers tab) hides that
  provider and all of its models from non-admin users and rejects user-facing
  chat/agent/task requests that try to use one of its models. When the
  configured `DEFAULT_MODEL` belongs to an admin-only provider, non-admins get
  the first model from their filtered catalog instead.
- **Two wire formats, resolved per model.** `format` is the provider default
  (`"openai"` when omitted; `"anthropic"` for a dedicated Messages API
  endpoint). Mixed providers such as CommandCode are detected automatically
  from each catalog row's `supported_endpoints` (`["/messages"]` →
  Anthropic; `["/chat/completions", …]` → OpenAI). Optional
  `modelFormats` overrides catalog detection with exact-id or glob keys:
  `{ "claude-*": "anthropic", "deepseek/*": "openai" }`. Anthropic models are
  served by `src/lib/providers/anthropic.ts`, an OpenAI-SDK-compatible facade
  that calls `<baseUrl>/messages` and translates requests/SSE back to the
  OpenAI chunk shape — so streaming, tool calls, images, thinking deltas, and
  usage work through the same completion/orchestrator paths. Provider config
  edits remain hot-reloadable; the picker badges such rows `MESSAGES`.
- Any number of providers can be active at once; inactive ones (empty
  resolved key) are excluded from routing and the catalog.
- `normalizeDefaultModel()` (now in `src/lib/providers/registry.ts`) keeps its
  legacy contract: already-prefixed → untouched; single active provider →
  auto-prefix; otherwise untouched. It runs at create time (chats, tasks,
  personas, custom agents) and again at request time (completion layer,
  orchestrator, vision candidates). Stored model ids keep routing because
  prefix stripping matches *configured* providers even when inactive.
- Env seeds were removed. On first boot after upgrading, `data/providers.json`
  must list every provider (the admin UI writes it atomically and reloads the
  in-memory snapshot without a restart). `PROVIDERS_CONFIG_PATH` still
  overrides the config file location (default `<DATA_DIR>/providers.json`).

## Admin area (/settings + /admin)

- **Identity:** `ADMIN_USERNAME` (must match an existing account) +
  `ADMIN_PASSWORD_HASH` (Argon2id, generated with `npm run admin:hash`). Both
  are required; when unset the admin area fails closed (404 for everyone).
- **Unlock:** `/settings` requires the admin password again for every visit.
  A signed, HttpOnly cookie (`<COOKIE_NAME>_admin`, HMAC bound to the admin
  userId, derived from `SESSION_ENCRYPTION_KEY`) keeps it unlocked for 30
  minutes; `/api/admin/unlock` is rate-limited per IP.
- **Surfaces:** `/settings` manages providers (`data/providers.json`), models
  (DEFAULT_MODEL, TITLE_MODEL, TASK_TITLE_MODEL, AGENT_VISION_MODEL,
  AGENT_VISION_FALLBACK_MODEL, MATRIX_MODEL → `data/settings.json`,
  hot-reloadable), the registration toggle, the attachment text budget
  (`attachments.maxTotalChars`, legacy env `ATTACHMENT_MAX_TOTAL_TEXT_CHARS`;
  0 = auto, 80% of the selected model's context window), and user accounts
  (paged list + full cascade delete incl. on-disk workspaces/uploads). `/admin` (Matrix
  personas/tasks/logs) is admin-identity-gated; all `/api/matrix/*` routes and
  `/api/admin/*` require the admin account (mutations also require the CSRF
  header). Non-admins get 404, never a redirect hint.
- **Model settings:** `src/lib/app-settings.ts` is the single source (mtime
  cached snapshot). Legacy env vars are still honored as a fallback only when
  the JSON field is absent, so existing `.env` files keep working until the
  first save from the UI.

## Matrix / Conduit integration (new, optional)

A self-hosted Matrix homeserver (Conduit) as a secure Agent<->User transport,
with three runtime modes (`chat` / `agent` / `persona`), a file-based memory
system, a cron/task scheduler, and oversight slash-commands — implemented in
`src/lib/matrix/`. Fully **self-gating**: unset `MATRIX_HOMESERVER_URL` and the
bot, scheduler, and `matrix_*` agent tool all stay idle (zero cost for non-
Matrix deploys). Spec: `Agent_matrix_implementation_spec.md`.

- **No new bot image.** The bot runs in-process (`instrumentation.ts` →
  `startMatrixBot`) and reaches Conduit in-stack at `http://conduit:6167`. It
  reuses the *same* agent pipeline (`runAgentExecution`) as web/mobile/email —
  no second engine. Agent/persona runs create a persistent Chat + AgentSession
  per Matrix room (mapped in `data/matrix/rooms.json`), so conversation memory
  persists across messages without stuffing prompts.
- **Compose:** the `conduit` service is under the `matrix` profile (start with
  `docker compose --profile full --profile matrix up -d`). Config:
  `deploy/conduit.toml` (hardened; edit `server_name` + `emergency_password` +
  keep `allow_registration=false`). Persisted at `./data/conduit`. Two
  reachability paths: the in-app bot reaches it at `http://conduit:6167` over
  `app-net`, while the reverse proxy reaches it at the host-published
  `192.168.0.36:6167` (this deploy uses NginxProxyManager as a SEPARATE
  container on the host bridge — it can't resolve the `conduit` service name, so
  6167 is bound to the host LAN IP, not to the container name). Proxy +
  `.well-known`: `deploy/nginx-matrix.conf.example` (matrix.<domain>, no basic
  auth — clients send access tokens). In NPM's GUI: Proxy Host → matrix.<domain>
  → Forward Hostname/IP `192.168.0.36`, Port `6167`, Scheme `http`.
- **Env** (all optional, in `.env.example`): `MATRIX_HOMESERVER_URL`,
  `MATRIX_SERVER_NAME`, `MATRIX_BOT_*` (access token OR user/pass; token cached
  in `data/matrix/token.json`), `MATRIX_OWNER_USER_ID` (trusted human),
  `MATRIX_OWNER_USERNAME` (existing chatinterface user the bot acts on behalf
  of — its `userKey` is resolved the same way as the headless task launcher),
  `MATRIX_ROOM_MAP` (`roomId:role,…` roles `general|control|thoughts`),
  `MATRIX_DEFAULT_MODE`, `MATRIX_DATA_DIR`,
  `MATRIX_SCHEDULER_INTERVAL_SECONDS` (`MATRIX_MODEL` now lives in the admin
  model settings).
- **State** (files under `MATRIX_DATA_DIR`): `personality.md`, `projects.md`,
  `facts.md`, `mode_status.json`, `conversation_index.json`, `tasks.json`,
  `rooms.json`, `logs/<date>.log`, `token.json`. Memory is never dumped whole
  into prompts — `memory.retrieveRelevant()` selects by keyword overlap + recency.
- **Oversight** (in the command/control room or DM): `/mode`, `/tasks`,
  `/task <id>|create|pause|resume|delete`, `/memory`, `/logs`, `/status`,
  `/room`, `/help`. Read-only mirror at `GET /api/matrix/state` (cookie-authed).
- **Matrix as an agent tool** (spec §11): when enabled, `matrix_*` tools
  (`matrix_send_message`, `matrix_list_rooms`, `matrix_room_history`,
  `matrix_create_task`, `matrix_list_tasks`, `matrix_task_control`,
  `matrix_set_mode`) are appended to the agent schemas
  (`getAgentToolSchemas`) + dispatched server-side in the orchestrator's
  `executeSandboxTool` (like `send_email`). E2EE/Olm is out of scope for the
  transport (private single-operator instance); `allow_encryption=true` leaves
  the door open for a focused follow-up.

## Filespace (zero-knowledge shared file workspaces, new)

A user-to-user encrypted file workspace at `/filespace` (sidebar link in the
chat UI). It is independent of the AI/agent stack: no model, no orchestrator,
no sandbox. A "workspace" is created from a user picker and holds folders,
files, version history, trash, an activity log, previews and zip downloads.

- **Zero-knowledge model.** All encryption happens in the browser
  (`src/lib/filespace/crypto.ts`). Each user has an ECDH P-256 vault identity;
  the private key is wrapped client-side with PBKDF2-SHA256(600k) + AES-256-GCM
  under a **vault passphrase**. A random 32-byte workspace key (WK) is wrapped
  per member with ephemeral ECDH + HKDF-SHA256. File bytes are chunked
  AES-256-GCM (4 MiB chunks, random 8-byte prefix + per-chunk IV, header and
  chunk index authenticated); every version has its own 32-byte file key
  wrapped with the WK. File/folder names, MIME, sizes *inside metadata*, tags,
  descriptions and activity messages are encrypted with the WK.
- **The server stores only opaque ciphertext.** It sees workspace/member IDs,
  the folder tree shape, entry `kind`, ciphertext sizes, timestamps and actor
  IDs. It never receives a passphrase, private key, WK, file key, file name,
  MIME type or file byte. The vault passphrase is intentionally separate from
  the login password (the login password is sent to the server); the UI warns
  about this. Web E2EE caveat: a compromised server that can serve modified
  JavaScript could capture the passphrase at unlock time.
- **Invites without a pre-existing vault.** If the invitee has no vault yet,
  the creator's browser wraps the WK with a 100-bit one-time code
  (`fsinvite` AAD, PBKDF2 150k) and stores only that blob. The code/link is
  shown once and lives in the URL **fragment** (never sent to the server). The
  invitee creates their vault, enters the code, re-wraps the WK for their own
  public key, and accepts. Direct adds (invitee already has a vault) skip the
  code and post the wrapped WK immediately.
- **Storage:** `data/filespace/<workspaceId>/<entryId>/<versionId>.enc` (raw
  ciphertext, streamed to disk with size limits). DB models: `FilespaceVault`,
  `FilespaceWorkspace`, `FilespaceMember`, `FilespaceInvite`,
  `FilespaceEntry`, `FilespaceEntryVersion`, `FilespaceEvent` (migration
  `20261110140000_add_filespace`). Access is enforced by membership checks on
  every endpoint; non-members get 404. Mutations require the CSRF header.
  Admin account deletion also removes the user's owned workspace ciphertext
  (`deleteUserAccount`), while memberships in other people's workspaces only
  cascade the DB row.
- **Env (all optional):** `FILESPACE_ENABLED` (default true),
  `FILESPACE_MAX_FILE_BYTES` (default 1 GiB), `FILESPACE_MAX_WORKSPACE_BYTES`
  (default 20 GiB), `FILESPACE_INVITE_TTL_HOURS` (default 168). No new service
  or image is needed; no Docker/compose/CI changes.
- **Routes:** `/filespace` (page) and `/api/filespace/*` (vault, users,
  workspaces, members, invites, entries, content, versions, events). Content
  uploads are streamed `PUT` bodies; downloads return ciphertext and the
  browser decrypts to a Blob/object URL.
- **Known limitation:** removing a member cannot cryptographically revoke a WK
  they may have cached. The UI warns about this and recommends deleting the
  workspace (a full re-key) for a clean break. The workspace is designed around
  two people; up to 8 members are accepted by the schema/API.
- **Tests:** `tests/filespace-crypto.test.ts` covers vault wrap/unlock,
  cross-member WK envelopes, invite-code wrapping, metadata AAD, file-key
  wrapping, multi-chunk round-trips, empty files, tampering/truncation/trailing
  data and workspace-id generation.

## Native desktop app (Tauri) + `/api/native/v1` (new)

A native Tauri 2 desktop client lives in `desktop-app/` with a shared TS
protocol package in `packages/native-protocol/` (golden fixtures mirrored by
Rust tests in `desktop-app/src-tauri/core/src/protocol.rs`). CI: `desktop-ci.yml`
(renderer typecheck/build, Rust core tests, shell `cargo check` on Ubuntu with
Tauri libs) and `desktop-release.yml` on `desktop-v*` tags.

- **Server API:** `/api/native/v1/*` is bearer device-token only (no cookies/
  CSRF) and requires `X-AgentChat-Protocol: 1`. Device auth rotates refresh
  tokens; replay revokes the device (`device.revoked` durable event). Durable
  events inbox SSE (`/events`) resumes via `Last-Event-ID`; native inference
  gateway (`/inference/chat`, `/inference/title`) forwards `x-session-id` as
  provider session affinity, with quotas/concurrency in `src/lib/native/quota.ts`.
- **Staging + ownership:** Mixed-mode cloud tools run on hidden staging chats
  (`nativeStaging`, `clientOrigin="native_staging"`) filtered from every web/
  native list/message/session route. Handoffs move chats between cloud and a
  device (`ownerKind="desktop"`, `ownerDeviceId`, `detachedAt`); detached chats
  render read-only on the web and every write route checks
  `getChatWriteBlock`/`chatWriteBlockJson` (409 `chat_owned_by_desktop` /
  `handoff_state_conflict`). Browser shows a detached banner + device modal.
- **Shared turn service:** `src/lib/agent/agent-turn-service.ts` runs the web
  execute route and native cloud-mode routes (`providerSessionId: chatId`,
  web `allowUserQuestions: true`, native headless false). `tool-executor.ts`
  holds the shared `executeSandboxTool` (including ask_user/PDF/vision tools);
  `tool-artifacts.ts` scans artifacts; `thinking-splitter.ts` holds splitters.
- **Message branching compatibility:** upstream branching (`parentId`,
  `activeLeafId`, `chat-tree.ts`) is respected by native transcript/handoff
  exports/imports (active branch only, activeLeafId reset on import/stage
  promotion) and chat list previews. Migration `20261226120000_add_native_desktop`
  rebuilds `Chat` and must keep/copy `activeLeafId` when applied after upstream migrations.
- **Admin/config:** native policy/limits live in `data/settings.json` `native`
  block, edited in `/settings → Desktop app`; no new required env vars.
  Deploy `/api/native/v1` on a subdomain without basic auth:
  `deploy/nginx-chatapi.conf.example`. App image change detection ignores
  `desktop-app/`; root tests require Node 22 (`node:sqlite`).

## Live computer-use testing workflow (mandatory for desktop changes)

Do NOT iterate on computer use by rebuilding the desktop app and asking the user
to test. Test it live on the host desktop from this workspace:

- Harness: `scripts/computer-live.sh` (builds `desktop-app/src-tauri/live-cli`
  and runs it on the real host via `flatpak-spawn --host` when called from the
  Flatpak sandbox). It compiles the real Rust `agentchat-core` engine +
  `X11CommandBackend` incrementally; no Tauri rebuild/reinstall needed.
  - `actions`: execute `computer_use` action JSON directly on the desktop.
    ```
    scripts/computer-live.sh actions --json '[{"action":"screen_size"},{"action":"windows"},{"action":"screenshot"}]' --shots-dir temp/live-shots
    ```
    Saves screenshots to `--shots-dir`; inspect them with the file Read tool.
  - `agent`: run a full local-engine turn with the real model (uses the desktop
    app's `~/.local/share/com.agentchat.desktop/auth.json` + native inference
    API, or `--auth-file`), same prompts/tools/permissions/computer backend as
    the desktop Local mode. Prints tool timeline/screenshots to stderr and the
    final answer to stdout; `--max-seconds` bounds runaway turns.
    ```
    scripts/computer-live.sh agent --instruction '...' --max-seconds 90 --workspace temp/live-agent-run --transcript temp/live-agent-run.json
    ```
- Safe target: `scripts/live-test-window.py` launches a Tk window titled
  "AgentChat Live Test" (Entry + Submit) and writes JSONL event log so
  click/typing/key results can be verified without touching the user's apps:
  `flatpak-spawn --host python3 scripts/live-test-window.py --log /tmp/agentchat-live-test.jsonl --seconds 120`
- Chat debugging: desktop local DB is `~/.local/share/com.agentchat.desktop/local.db`
  (`chats`, `messages`, `subagent_runs`); screenshots live under
  `~/.local/share/com.agentchat.desktop/workspaces/<chatId>/temp/computer-screenshot-*.jpg`.
  Export via sqlite3/python; `tool_calls` JSON holds arguments/output (images
  stripped, paths kept).
- Auth safety: the refresh token in `auth.json` is single-use per rotation. The
  live-cli re-reads `auth.json` before refreshing and writes it back atomically;
  the desktop app calls `AppState::sync_auth_from_disk()` (mtime-based) before
  every auth use. Any new test client sharing the desktop auth file must do the
  same, otherwise the server detects refresh-token replay and revokes the whole
  device (logging the user out).
- Workflow rule: make the Rust/core change, run the direct `actions` probe, then
  run `agent` on the safe test window to validate end-to-end before handing off.
  The safe window includes an Entry/Submit plus a scrollable text area that logs
  drag and scroll events, so input methods can be tested without touching user
  apps. For Vivaldi-specific behavior, use a fresh window/tab and clean up afterward.

## Local desktop build/install (available)

The host now has the Tauri build dependencies installed (`webkit2gtk4.1-devel`,
`gtk3-devel`, `libsoup3-devel`, `librsvg2-devel`, `libappindicator-gtk3-devel`,
plus `patchelf`, `rpm-build`, `cargo`, `node`), so full desktop builds can be
done locally without waiting for GitHub Actions. Run host commands from the
Flatpak sandbox via `flatpak-spawn --host`:

```bash
flatpak-spawn --host sh -c 'cd /home/nicoolodion/Nextcloud/Projects/AgentChat/desktop-app && npm run tauri:build -- --bundles rpm'
```

- Release binary: `desktop-app/src-tauri/target/release/agentchat-desktop`
  (can be launched directly on the host for testing without installing).
- RPM: `desktop-app/src-tauri/target/release/bundle/rpm/AgentChat-<version>-1.x86_64.rpm`;
  install with `sudo rpm -Uvh <rpm>` (sudo may prompt for the user's password).
- For fast computer-use iteration still prefer `scripts/computer-live.sh`; use
  the local Tauri build when testing UI/frontend/Tauri-shell changes or when a
  full app run is needed.

## Versioning and release tags

Web version lives in `src/lib/version.ts` (`vX.Y.Z`); desktop version lives in
`desktop-app/package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`,
`src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` (`X.Y.Z`). When a version is
bumped, always commit + push and create the matching annotated tag(s) together:
`vX.Y.Z` for web, `desktop-vX.Y.Z` for desktop.
