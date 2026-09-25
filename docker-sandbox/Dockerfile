# Chatinterface Agent Docker Sandbox — thin application layer.
#
# The heavy, slow-changing layers (apt packages, Node.js, .NET SDK, pip/Playwright
# installs, PP-OCRv6 safetensors and the OCR/Whisper model caches) live in the
# base image built from docker-sandbox/Dockerfile.base and published as
# ghcr.io/nicoolodion/agentchat-agent-base. This file only adds the sandbox
# server code, so editing docker-sandbox/app/** produces a small, fast layer
# instead of a multi-GB rebuild / push / pull.
#
# CI passes the exact base tag built for the run:
#   docker build --build-arg SANDBOX_BASE_IMAGE=ghcr.io/nicoolodion/agentchat-agent-base:<sha> .
# Local/dev builds (docker-compose.agent.yml) default to :latest.
#
# The base image must exist before building. If it is missing locally, build it
# from Dockerfile.base (see that file) or let Docker pull it from GHCR.

ARG SANDBOX_BASE_IMAGE=ghcr.io/nicoolodion/agentchat-agent-base:latest
FROM ${SANDBOX_BASE_IMAGE}

LABEL maintainer="chatinterface" \
      description="Isolated execution environment for Chatinterface Agent" \
      version="1.0.0"

WORKDIR /app

# ── Application code ──────────────────────────────────────────────────────────
# SECURITY: copied as root:root and made non-writable (dirs 0755, files 0644,
# entrypoint.sh executable). The sandbox runtime user can read/import these but
# cannot modify them, so a session cannot backdoor the API server itself.
COPY app/lib/ /app/lib/
COPY app/scripts/ /app/scripts/
COPY entrypoint.sh /app/entrypoint.sh
COPY supervisord.conf /app/supervisord.conf

RUN chmod 0755 /app /app/lib /app/scripts \
    && find /app/lib /app/scripts -type d -exec chmod 0755 {} + \
    && find /app/lib /app/scripts -type f -exec chmod 0644 {} + \
    && chmod 0755 /app/entrypoint.sh \
    && chmod 0644 /app/supervisord.conf

RUN mkdir -p /workspace && chown -R sandbox:sandbox /workspace && chmod 0750 /workspace

# ── Health check ──────────────────────────────────────────────────────────────
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:8080/health', timeout=5)" || exit 1

EXPOSE 8080

ENTRYPOINT ["/app/entrypoint.sh"]
