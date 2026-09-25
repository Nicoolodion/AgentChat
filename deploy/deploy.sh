#!/bin/sh
# Deploy script run by the deploy-webhook container.
#
# It runs against the HOST's docker daemon (via the mounted docker.sock) and
# operates on the repo checked out on the host at $HOST_DEPLOY_PATH. The
# container bind-mounts that path at the SAME absolute path, so `docker compose`
# resolves relative volume binds (like ./data:/app/data) against the real host
# directory.
#
# ONLY-CHANGED-SERVICES: the convergence step is a plain
#   docker compose up -d --no-deps app agent-sandbox
# Compose pulls each service (pull_policy: always) and recreates a container
# only when its image or its compose config (env, ports, volumes, ...) actually
# changed; untouched services keep running. This is what stops an app-only
# commit from re-pulling the multi-GB sandbox image and restarting the sandbox
# (which also killed every in-flight agent session). Health is then verified
# only for services that were actually recreated.
#
# IMPORTANT: this script updates app + agent-sandbox ONLY. It deliberately does
# NOT recreate the deploy-webhook container itself, because that would kill the
# process serving this HTTP response mid-flight. The webhook image is updated
# manually (rare: only when deploy.sh / server.py / Dockerfile change) via:
#   docker compose --profile full pull deploy-webhook
#   docker compose --profile full up -d --no-deps --force-recreate deploy-webhook
set -eu

cd "${HOST_DEPLOY_PATH:?HOST_DEPLOY_PATH is not set}"

APP_SERVICE="app"
APP_CONTAINER="chatinterface-app"
APP_IMAGE="ghcr.io/nicoolodion/agentchat:latest"

SANDBOX_SERVICE="agent-sandbox"
SANDBOX_CONTAINER="chatinterface-agent-sandbox"
SANDBOX_IMAGE="ghcr.io/nicoolodion/agentchat-agent:latest"

APP_HEALTH_TIMEOUT="${DEPLOY_HEALTH_TIMEOUT_S:-90}"
# The sandbox healthcheck has a 60s start-period (its OCR/Whisper bootstrap runs
# in the background), so it needs a longer budget than the app.
SANDBOX_HEALTH_TIMEOUT="${DEPLOY_SANDBOX_HEALTH_TIMEOUT_S:-150}"

container_id() {
  docker inspect --format '{{.Id}}' "$1" 2>/dev/null || echo ""
}

container_image_id() {
  docker inspect --format '{{.Image}}' "$1" 2>/dev/null || echo ""
}

# Waits up to $2 seconds for the compose healthcheck of container $1 to report
# healthy. Exits 1 on "unhealthy" or when the budget elapses.
wait_healthy() {
  name="$1"
  timeout="$2"
  echo "==> waiting for health of $name (${timeout}s budget)"
  i=0
  status="missing"
  while [ "$i" -lt "$timeout" ]; do
    status=$(docker inspect --format '{{.State.Health.Status}}' "$name" 2>/dev/null || echo "missing")
    case "$status" in
      healthy) echo "  $name is healthy"; return 0 ;;
      unhealthy) echo "  $name reported UNHEALTHY"; return 1 ;;
    esac
    sleep 5
    i=$((i + 5))
  done
  echo "  timed out waiting for $name to become healthy (last status: ${status})"
  return 1
}

# Re-tags the pre-deploy image as the service's :latest and recreates the
# container from it. $1=container  $2=image ref  $3=previous image id  $4=service
rollback() {
  container="$1"
  ref="$2"
  old_image="$3"
  service="$4"
  if [ -z "$old_image" ]; then
    echo "!!! no previous image recorded for $container; cannot roll back"
    return 0
  fi
  echo "!!! rolling $container back to $old_image"
  # The image ID is still present locally; re-point the tag before the recreate
  # so subsequent pulls/restarts stay on the previous build. `--pull never` is
  # essential here: the services use `pull_policy: always`, so without it the
  # recreate would immediately re-pull the registry tag and overwrite the
  # rollback with the bad image it was just rolled back from.
  docker tag "$old_image" "$ref" 2>/dev/null || true
  if ! docker compose --profile full up -d --no-deps --force-recreate --pull never "$service"; then
    echo "  WARN: rollback recreate failed (compose without --pull support?) — $container may still be on the failed image"
  fi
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

# Capture the pre-deploy container + image IDs so we can tell what was recreated
# and roll a failed service back.
APP_OLD_CONTAINER=$(container_id "$APP_CONTAINER")
SANDBOX_OLD_CONTAINER=$(container_id "$SANDBOX_CONTAINER")
APP_OLD_IMAGE=$(container_image_id "$APP_CONTAINER")
SANDBOX_OLD_IMAGE=$(container_image_id "$SANDBOX_CONTAINER")

echo "==> converging app + agent-sandbox (pull + recreate only what changed)"
docker compose --profile full up -d --no-deps "$APP_SERVICE" "$SANDBOX_SERVICE"

APP_NEW_CONTAINER=$(container_id "$APP_CONTAINER")
SANDBOX_NEW_CONTAINER=$(container_id "$SANDBOX_CONTAINER")

APP_RECREATED=0
if [ -z "$APP_OLD_CONTAINER" ] || [ "$APP_OLD_CONTAINER" != "$APP_NEW_CONTAINER" ]; then
  APP_RECREATED=1
  echo "==> app was recreated"
else
  echo "==> app already up to date (not recreated)"
fi

SANDBOX_RECREATED=0
if [ -z "$SANDBOX_OLD_CONTAINER" ] || [ "$SANDBOX_OLD_CONTAINER" != "$SANDBOX_NEW_CONTAINER" ]; then
  SANDBOX_RECREATED=1
  echo "==> agent-sandbox was recreated"
else
  echo "==> agent-sandbox already up to date (not recreated)"
fi

if [ "$APP_RECREATED" = "1" ]; then
  if ! wait_healthy "$APP_CONTAINER" "$APP_HEALTH_TIMEOUT"; then
    echo "!!! deploy failed health check for $APP_CONTAINER"
    rollback "$APP_CONTAINER" "$APP_IMAGE" "$APP_OLD_IMAGE" "$APP_SERVICE"
    echo "!!! rollback attempted; manual intervention may be required"
    exit 1
  fi
fi

if [ "$SANDBOX_RECREATED" = "1" ]; then
  if ! wait_healthy "$SANDBOX_CONTAINER" "$SANDBOX_HEALTH_TIMEOUT"; then
    echo "!!! deploy failed health check for $SANDBOX_CONTAINER"
    rollback "$SANDBOX_CONTAINER" "$SANDBOX_IMAGE" "$SANDBOX_OLD_IMAGE" "$SANDBOX_SERVICE"
    echo "!!! rollback attempted; manual intervention may be required"
    exit 1
  fi
fi

# Only prune dangling images now that the new deploy is verified healthy.
echo "==> pruning dangling images"
docker image prune -f

echo "==> done. current state:"
docker compose --profile full ps
