#!/bin/sh
# Deploy script run by the deploy-webhook container.
#
# It runs against the HOST's docker daemon (via the mounted docker.sock) and
# operates on the repo checked out on the host at $HOST_DEPLOY_PATH. The
# container bind-mounts that path at the SAME absolute path, so `docker compose`
# resolves relative volume binds (like ./data:/app/data) against the real host
# directory.
#
# IMPORTANT: this script updates app + agent-sandbox ONLY. It deliberately does
# NOT recreate the deploy-webhook container itself, because that would kill the
# process serving this HTTP response mid-flight. The webhook image is updated
# manually (rare: only when deploy.sh / server.py / Dockerfile change) via:
#   docker compose --profile full pull deploy-webhook
#   docker compose --profile full up -d --no-deps --force-recreate deploy-webhook
set -eu

cd "${HOST_DEPLOY_PATH:?HOST_DEPLOY_PATH is not set}"

# Health-verification helper: waits up to DEPLOY_HEALTH_TIMEOUT_S (default 90s)
# for the app container to report healthy via its compose healthcheck. Exits 1
# when the timeout elapses.
wait_healthy() {
  timeout="${DEPLOY_HEALTH_TIMEOUT_S:-90}"
  echo "==> waiting for health (${timeout}s budget)"
  i=0
  while [ "$i" -lt "$timeout" ]; do
    status=$(docker inspect --format '{{.State.Health.Status}}' chatinterface-app 2>/dev/null || echo "missing")
    case "$status" in
      healthy) echo "  app is healthy"; return 0 ;;
      unhealthy) echo "  app reported UNHEALTHY"; return 1 ;;
    esac
    sleep 5
    i=$((i + 5))
  done
  echo "  timed out waiting for app to become healthy (last status: ${status})"
  return 1
}

echo "==> git: fetch + reset to origin/master"
# The compose directory is mounted read-only in production (see docker-
# compose.yml, C10), so fetch/reset may be unable to write to .git or the
# working tree. Treat that as best-effort: image pulls + container recreation
# below still apply the latest images. For docker-compose.yml / deploy file
# changes, git-pull on the host (with a temporarily writable mount) is still
# required.
if ! git fetch --all || ! git reset --hard origin/master; then
  echo "  WARN: git update failed or skipped (checkout may be read-only); continuing with current docker-compose.yml"
fi

# Capture the previous image IDs so we can roll back if the new images fail
# their health check. `docker image prune` would destroy these, so we do NOT
# prune before verification.
APP_OLD_IMAGE=$(docker inspect --format '{{.Image}}' chatinterface-app 2>/dev/null || echo "")
SANDBOX_OLD_IMAGE=$(docker inspect --format '{{.Image}}' chatinterface-agent-sandbox 2>/dev/null || echo "")

echo "==> pulling app + agent-sandbox images"
docker compose --profile full pull app agent-sandbox

echo "==> recreating app + agent-sandbox (no deps, no self-restart)"
docker compose --profile full up -d --no-deps --force-recreate app agent-sandbox

if ! wait_healthy; then
  echo "!!! deploy failed health check — rolling back to previous images"
  if [ -n "$APP_OLD_IMAGE" ]; then
    docker compose --profile full up -d --no-deps --force-recreate --quiet-pull \
      app
    # Re-tag the previous image as latest so subsequent pulls/restarts stay on it.
    # (The image ID is still present locally; `docker compose` recreated the
    # container from the new latest, so re-point the tag before the next recreate.)
    docker tag "$APP_OLD_IMAGE" "ghcr.io/nicoolodion/agentchat:latest" 2>/dev/null || true
    docker compose --profile full up -d --no-deps --force-recreate app || true
  fi
  if [ -n "$SANDBOX_OLD_IMAGE" ]; then
    docker tag "$SANDBOX_OLD_IMAGE" "ghcr.io/nicoolodion/agentchat-agent:latest" 2>/dev/null || true
    docker compose --profile full up -d --no-deps --force-recreate agent-sandbox || true
  fi
  echo "!!! rollback attempted; manual intervention may be required"
  exit 1
fi

# Only prune dangling images now that the new deploy is verified healthy.
echo "==> pruning dangling images"
docker image prune -f

echo "==> done. current state:"
docker compose --profile full ps
