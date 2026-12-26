# AgentChat Desktop (Tauri)

Native desktop client sharing the same protocol, provider gateway and agent
engine semantics as the web app. Built with Tauri 2 (Rust) + React 19 + Vite.

## What it does

- **Local mode** — Rust agent engine loop (streamed inference through the
  server's native gateway), local tools (`file_read`, `file_write`,
  `file_edit`, `file_list`, `file_search`, `file_delete`, `shell`), plus the
  `computer_use` and `spawn_subagent` tool definitions. Permission modes
  (Ask / Accept edits / Plan / Full access) with approval prompts, checkpoints,
  MCP stdio servers (`mcp__<id>__<tool>`), subagent turns (internal child
  streams don't interleave with the parent reply, approvals still surface),
  and computer use (X11 command backend: `xdotool` +
  `scrot`/`import`/`gnome-screenshot`).
- **Mixed mode** — local tools plus the server's cloud tool catalog
  (`cloud_*`, with read-only classification aligned to the server's
  `READ_ONLY_TOOLS`), the staging workspace bridge (`cloud_stage_files`,
  `cloud_download_file`, `cloud_list_files`, `cloud_delete_file`) and cloud
  task creation (`cloud_create_task`, only advertised when the server
  `allowCloudTasks` ceiling permits it).
- **Cloud mode** — server chats rendered in the desktop, cloud-mode SSE
  streaming, attachments, and cloud task results/artifacts.
- **Handoff** — push a local chat to the server (`to_cloud`: workspace files +
  canonical transcript, optional auto-continuation) and pull a cloud chat back
  to this device (`to_desktop`: files + transcript import, server workspace
  deleted, web history frozen read-only).
- **Cloud task wakes** — the desktop subscribes to its durable
  `/api/native/v1/events` inbox; completion events wake the parent local chat
  with a hidden note and a continuation turn.
- **Durable inbox + workspaces** — SSE reconnects resume from the last event
  id; chat history, handoff records and checkpoints live in local SQLite
  (`<app-data>/local.db`).
- **Settings** — theme (dark/light/system), connection URL, default model,
  permission mode, reasoning effort, MCP servers, computer-use consent.
- **Packaging** — GitHub Actions `.github/workflows/desktop-release.yml`
  builds release artifacts on `desktop-v*` tags; `desktop-ci.yml` runs the
  protocol mirror + core tests + renderer typecheck/build and compile-checks
  the Tauri shell crate on an Ubuntu runner with the required system libs.

## Layout

```
desktop-app/
  src/                 React renderer (Vite esbuild JSX)
  src-tauri/
    Cargo.toml         Tauri shell (workspace root)
    src/               Tauri commands: auth, gateway, engine host, handoff, cloud rest/SSE
    core/              Pure Rust crate (protocol mirror, SQLite store, tools, permissions,
                       engine loop, MCP client, computer-use trait, checkpoints, sync)
    tauri.conf.json
    capabilities/default.json
    icons/
```

The protocol mirror lives in `src-tauri/core/src/protocol.rs` and is tested
against `packages/native-protocol/fixtures/*.json` (alongside the TypeScript
fixture tests), so wire drift fails on either side.

## Development

Prerequisites: Node 22+, Rust stable, and on Linux the Tauri system libraries
(`libwebkit2gtk-4.1-dev`, `libappindicator3-dev`, `libayatana-appindicator3-dev`,
`librsvg2-dev`, `patchelf`, `libssl-dev`, `libxdo-dev`, build-essential).

```bash
# Renderer only (browser preview; Tauri IPC is unavailable outside the shell)
cd desktop-app
npm install
npm run dev:web        # http://127.0.0.1:1421

# Full Tauri dev app
npm run tauri:dev

# Core Rust tests (no webkit dependency — safe in constrained environments)
cd src-tauri && cargo test -p agentchat-core

# Core smoke check
cd src-tauri && cargo check -p agentchat-core

# Renderer checks
cd desktop-app && npm run typecheck && npm run build:web
```

The Tauri shell crate (`agentchat-desktop`) requires the webkit2gtk dev
package; `cargo test -p agentchat-core` and the renderer build work without
it.

## Server prerequisites

1. The app is running and reachable at a dedicated subdomain for the native
   API (`/api/native/v1/*`), **without basic auth** in front of it — the
   desktop sends `Authorization: Bearer <device token>` and
   `X-AgentChat-Protocol: 1`. See `deploy/nginx-chatapi.conf.example`.
2. Admin enables the desktop integration and configures limits/policy under
   **/settings → Desktop app** (hot-reloadable `native` block in
   `data/settings.json`).
3. No new required environment variables. Optional native tuning lives in the
   admin settings; existing `SESSION_ENCRYPTION_KEY` wraps device token user
   keys exactly like mobile bearer tokens.

## Security notes

- Access tokens are opaque random secrets stored only as hashes server-side;
  refresh tokens rotate on every use and replay revokes the whole device.
  The desktop keeps tokens in `<app-data>/auth.json` (0600) and mirrors the
  refresh token to the OS keychain best-effort.
- Transcripts and event payloads are stored encrypted server-side
  (`transcriptCipher`, `payloadCipher`); local SQLite stores local content
  unencrypted on the device, like any local desktop app.
- Handoff upload temp files live under `data/native-handoffs/<id>/` and are
  removed on commit/abort/expiry; local pull staging lives under
  `<app-data>/handoff-staging/<id>/` and is removed after import. Paths are
  validated against traversal and symlink escapes both server-side and in the
  Rust workspace layer. Pull verifies each file's size and SHA-256 during
  download (and again during import) before replacing the local workspace.
- Handoff/checkpoint/delete/permission changes are blocked while a local run is
  active for that chat; refresh-token rotation is single-flight so concurrent
  desktop requests cannot replay a rotated token and revoke the device.
- Computer use requires the admin ceiling `allowComputerUse` and, when
  `requireComputerUseGrant` is set, a local grant: the persistent *Computer-use
  consent* setting grants at the start of each local run, or the per-tool
  approval dialog grants it with Allow once / Allow for session. Ask and
  Accept edits still prompt per tool in their modes.
- Local tool approval prompts: Ask prompts for every non-read tool (server
  read-only `cloud_*` tools auto-allow), Accept edits auto-approves workspace
  writes only, Plan denies all non-read tools, Full access is downgraded to Ask
  when the server ceiling forbids it. MCP, subagent, computer-use and cloud
  task tools are denied when their ceilings are off; cloud/MCP tool definitions
  with names the gateway schema rejects (or >80 chars) are not advertised, and
  MCP calls have a 60s timeout.

## Known limitations

- The Linux computer-use backend drives X11 via `xdotool` and a screenshot
  CLI; Wayland sessions and Windows/macOS input backends are not implemented
  yet (the trait is platform-agnostic and the engine handles a missing backend
  gracefully).
- Cloud-mode transcription of normal (non-agent) cloud chats streams
  content/reasoning/done/title over SSE; advanced web-only custom-agent
  character tooling is intentionally not mirrored in the desktop cloud UI.
- **ask_user is not available in the desktop/native agent path**: upstream
  enables interactive user questions only in the web chat route; the native
  agent-session turn service leaves `allowUserQuestions` off, and the desktop
  cloud UI has no question card or answer endpoint. The local Rust engine also
  has no `ask_user` tool.
- **Provider session affinity (`x-session-id`)**: cloud/native agent turns
  pass the chat id as `providerSessionId` server-side. The local engine sends
  `x-session-id: <chat id>` on its `/api/native/v1/inference/chat` request, but
  that native inference route currently accepts no conversation id and does not
  forward it into the provider completion options; local inference therefore
  lacks provider session affinity until the server route consumes it.
- **Auto-continuation after push-to-cloud** starts on the server after handoff
  commit; the desktop reloads chat detail on handoff/completed events or on
  reopen rather than streaming that server continuation live.
- Large file streaming: handoff push streams uploads (`ReaderStream`), pull
  streams downloads and verifies size/SHA-256; cloud attachment/artifact
  downloads stream to disk, while multipart attachment uploads still read each
  file into memory in the Tauri shell. Workspace staging/scan hashes files in
  64 KiB chunks.
- The local engine is synchronous inside `spawn_blocking`; cancelling a turn
  during a long model wait (before the first streamed line) is only observed
  once the next line arrives (or via the request abort when the stream closes).
- Tauri desktop window icon is a generated placeholder mark; replace
  `src-tauri/icons/*` with branded assets before shipping branded builds.
