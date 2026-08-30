<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

## Deployment (do not run your own local-docker build path)

Production images are built by GitHub Actions and published to GHCR; the
production `docker-compose.yml` references prebuilt images only (no `build:`
keys). When changing container-related files, keep this in sync:

- `Dockerfile` (app), `docker-sandbox/Dockerfile` (sandbox), `deploy/Dockerfile`
  (webhook receiver) are the build inputs. CI builds all three for `linux/amd64`
  and tags `latest` plus the commit SHA.
- Image names: `ghcr.io/nicoolodion/agentchat`, `…-agent`, `…-webhook`. If you
  rename a service/image, update `.github/workflows/build-and-deploy.yml` AND
  the `image:` fields in `docker-compose.yml` together.
- Do NOT re-add `build:` to `docker-compose.yml` for production. Local
  building is still available via dev compose files / `npm run dev`.
- The deploy step is a POST to the `deploy-webhook` container through the user's
  reverse proxy (no inbound SSH). `deploy/deploy.sh` updates app + sandbox ONLY
  (never itself — avoids killing its own HTTP response). Webhook image updates
  are manual:
    docker compose --profile full pull deploy-webhook
    docker compose --profile full up -d --no-deps --force-recreate deploy-webhook
- `.env` is gitignored and never overwritten by deploys; env changes are still
  applied by hand on the host. `HOST_DEPLOY_PATH` and `WEBHOOK_SECRET` must be
  set in `.env` (matched by the `WEBHOOK_SECRET` GitHub secret).

Workflow: `.github/workflows/build-and-deploy.yml` (build -> push -> POST to
webhook on push to `master` or manual dispatch).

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
`NTFY_DEFAULT_AUTH` (push), `MOBILE_TOKEN_TTL_HOURS`, `PUBLIC_BASE_URL`,
`TASK_TITLE_MODEL`. Documented in `.env.example`. The IMAP poller is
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
(`src/lib/providers/`) over OpenAI-compatible endpoints. Providers are
configured in **`data/providers.json`** (gitignored, hot-reloadable — no
restart needed) and/or seeded from legacy env vars
(`NANOGPT_*`, `NEURALWATT_*`, `COMMANDCODE_*`). A config-file entry with the
same id overrides its env seed.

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
- **`headers`** are sent with every request. The seeded `commandcode` provider
  enables **`x-cmd-zdr: 1` (zero data retention) by default**; when a model has
  no ZDR-capable upstream the provider answers 422 `cmd_zdr_no_providers` and
  the completion layer automatically retries once without the header — ZDR is
  used when possible, not mandated (the chat UI shows `ZDR unavailable` in the
  message meta line when that happens). `apiKeyEnv` reads the key from an
  env var instead of putting it in the JSON file. `format: "anthropic"` is
  reserved — the app speaks OpenAI wire format only, so **Claude models on
  CommandCode are rejected by the upstream 400** (wrong endpoint); the picker
  badges `claude*` rows `ANTHROPIC-ONLY`.
- Any number of providers can be active at once; inactive ones (empty
  resolved key) are excluded from routing and the catalog.
- `normalizeDefaultModel()` (now in `src/lib/providers/registry.ts`) keeps its
  legacy contract: already-prefixed → untouched; single active provider →
  auto-prefix; otherwise untouched. It runs at create time (chats, tasks,
  personas, custom agents) and again at request time (completion layer,
  orchestrator, vision candidates). Stored model ids keep routing because
  prefix stripping matches *configured* providers even when inactive.
- Env seeds reproduce the legacy two-provider behavior exactly:
  `NANOGPT_API_KEY` → provider `nanogpt` (no prefix, type `nanogpt`),
  `NEURALWATT_API_KEY` → provider `neuralwatt` (prefix `neuralwatt:`, type
  `neuralwatt`), `COMMANDCODE_API_KEY` → provider `commandcode` (prefix
  `cmd:`). `PROVIDERS_CONFIG_PATH` overrides the config file location
  (default `<DATA_DIR>/providers.json`).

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
  `MATRIX_DEFAULT_MODE`, `MATRIX_MODEL`, `MATRIX_DATA_DIR`,
  `MATRIX_SCHEDULER_INTERVAL_SECONDS`.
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
