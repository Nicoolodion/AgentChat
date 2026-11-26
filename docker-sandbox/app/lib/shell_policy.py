"""Shell-command policy for the agent sandbox (denylist + /app/skills rules).

Lives in its own stdlib-only module so it can be unit-tested without importing
the sandbox server (which pulls in Flask, OCR/whisper engines and Linux-only
imports).

This is defense-in-depth string matching, NOT a security boundary: a determined
caller can evade it, which is why OS-level execution containment (per-session
uid + container netns + host/VPN firewall) is the real protection.
"""

import re

# A conservative PATH for session shell commands: user toolchain locations only.
# No write access to /app, /etc, /usr/local/bin etc. is implied by PATH; this
# just avoids leaking odd host binaries into the session env.
RESTRICTED_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"


BLACKLISTED_SHELL_PATTERNS = [
    # Destructive commands against the root filesystem / system dirs. A path
    # under /tmp or /workspace is ordinary cleanup and must NOT be blocked:
    # the old `rm\s+-rf\s+/` matched `rm -rf /tmp/build` and every absolute
    # workspace path.
    re.compile(
        r"rm\s+-(?:rf|fr)\s+(?:/|/\*)(?:\s|$)"
        r"|rm\s+-(?:rf|fr)\s+/(?:etc|usr|bin|sbin|lib|lib64|var|boot|root|home|"
        r"opt|srv|proc|sys|dev|app|run)(?:/|\s|$)",
        re.IGNORECASE,
    ),
    re.compile(r"mkfs\.", re.IGNORECASE),
    re.compile(r":\(\)\{\s*:\|:&\s*\};:", re.IGNORECASE),
    re.compile(r"dd\s+if=/dev/zero", re.IGNORECASE),
    re.compile(r">\s*/dev/sda", re.IGNORECASE),
    re.compile(r"curl\s+.*\|\s*sh", re.IGNORECASE),
    re.compile(r"wget\s+.*\|\s*sh", re.IGNORECASE),
    re.compile(r"base64\s+.*\|\s*sh", re.IGNORECASE),
    re.compile(r"printf\s+.*\|\s*sh", re.IGNORECASE),
    re.compile(r"xargs\s+sh", re.IGNORECASE),
    # Only as a command of its own: the old unanchored patterns blocked
    # `grep -r "eval " .`, `rg 'exec sh'`, docstrings, etc.
    re.compile(r"(?:^|[;&|]\s*)eval\s+", re.IGNORECASE),
    re.compile(r"(?:^|[;&|]\s*)exec\s+sh", re.IGNORECASE),
    re.compile(r"\$\(\s*rm\s", re.IGNORECASE),
    re.compile(r"chmod\s+[0-7]*777", re.IGNORECASE),
    re.compile(r"chown\s+.*root", re.IGNORECASE),
    re.compile(r"/etc/passwd", re.IGNORECASE),
    re.compile(r"/etc/shadow", re.IGNORECASE),
    # Shell is the one path that bypasses the file-tool path validator (audit
    # 2.3). Block obvious attempts to read/patch the API server, read other
    # sessions' data, or introspect the host/processes.
    #
    # /app/lib and /app/scripts are server code: always blocked. /app/skills is
    # the user-facing skill/asset tree (mounted read-only, and already served by
    # file_read). Blocking it outright forced the agent to work around file_read
    # truncation by shelling out to `grep /app/skills/...` — which then hit this
    # policy and 403'd. So /app/skills is allowed for *read-only* commands only;
    # see _is_shell_skills_readonly. Anything that writes to / executes from
    # /app/skills continues to be blocked.
    re.compile(r"/app/(lib|scripts)", re.IGNORECASE),
    re.compile(r"/proc/(self|\d+)/(environ|fd|maps|mem)", re.IGNORECASE),
    re.compile(r"/sys/(kernel|class|devices)", re.IGNORECASE),
    re.compile(r"/\.dockerenv", re.IGNORECASE),
    re.compile(r">+\s*/app\b", re.IGNORECASE),
]

# Commands that write to, redirect into, or execute a path under /app/skills.
_SKILLS_WRITE_OR_EXEC = [
    re.compile(r">>{0,1}\s*/app/skills", re.IGNORECASE),
    re.compile(r">\s*['\"]?/app/skills", re.IGNORECASE),
    re.compile(r"\btee\b", re.IGNORECASE),
    re.compile(r"\bdd\b.*of=/app/skills", re.IGNORECASE),
    re.compile(r"\b(cp|mv|install|rsync)\b.*\s+/app/skills", re.IGNORECASE),
    re.compile(
        r"\b(rm|mv|cp|ln|touch|mkdir|rmdir|truncate|install|dd|rsync|tee)\b"
        r"[^;&|]*\s/app/skills", re.IGNORECASE,
    ),
    re.compile(
        r"\b(sed|perl|python3?)\b[^;&|]*\s-(?:i|W)\b.*\s/app/skills",
        re.IGNORECASE,
    ),
    re.compile(r"^\s*/app/skills/\S+", re.IGNORECASE),              # run directly
    re.compile(r"\b(source|\.)\s+/app/skills", re.IGNORECASE),      # shell source
    re.compile(r"\b(sh|bash|dash|zsh|ksh)\s+/app/skills", re.IGNORECASE),
    re.compile(r"\b(python3?|pypy3?)\s+/app/skills", re.IGNORECASE),
    re.compile(r"\b(node|npm|npx)\s+/app/skills", re.IGNORECASE),
    re.compile(r"\b(dotnet)\s+\S+\s+/app/skills", re.IGNORECASE),   # dotnet <cmd> <script>
    re.compile(r"\b(perl|ruby)\s+/app/skills", re.IGNORECASE),
    re.compile(r"\bexec\s+/app/skills", re.IGNORECASE),
]

_CD_TO_APP_RE = re.compile(r"\bcd\s+['\"]?/app(?:/|\s|$|&|;)", re.IGNORECASE)


def _references_skills_tree(command: str) -> bool:
    """True when the command refers to the server's skill tree.

    ``/app/skills`` is unambiguous. A relative ``skills/`` path only means the
    skill tree when the command first cd's into /app; otherwise it is the
    session's own local directory (agents legitimately create ``skills/…``
    folders in their workspace) and must not be policed.
    """
    return "/app/skills" in command or bool(_CD_TO_APP_RE.search(command))


def _is_shell_skills_readonly(command: str) -> bool:
    """Return True if `command` touches the skill tree only in read-only ways.

    /app/skills is the user-facing skill/asset tree (mounted read-only in the
    container) and file_read already serves it. But because file_read used to
    truncate large files (e.g. skills/docx/.../Example.cs, ~36k chars), the
    agent fell back to `grep -n -A 30 ... /app/skills/... | head` — which the
    blanket /app/(lib|scripts|skills) pattern blocked. We now allow read-only
    shell access to /app/skills so that fallback works; anything that writes
    to, redirects into, or executes files under /app/skills is still blocked.

    Defense-in-depth only — string matching is evadable; the read-only mount
    is the real guarantee.
    """
    if "/app/skills" not in command and "skills/" not in command:
        return False
    # After `cd /app`, a relative `skills/...` path IS the skill tree; normalize
    # it so the write/exec patterns below see the absolute form too.
    probe = command
    if _CD_TO_APP_RE.search(command):
        probe = re.sub(r"(?<![\w/])skills/", "/app/skills/", command)
    for pattern in _SKILLS_WRITE_OR_EXEC:
        if pattern.search(probe):
            return False
    return True


def is_shell_blacklisted(command: str) -> bool:
    """True when the command is denied by the sandbox shell denylist."""
    for pattern in BLACKLISTED_SHELL_PATTERNS:
        if pattern.search(command):
            return True
    # The skill tree is allowed only for read-only commands; anything else that
    # touches it (writes/redirects/exec) is blocked. /app/lib and /app/scripts
    # are blocked unconditionally (handled above).
    if _references_skills_tree(command) and not _is_shell_skills_readonly(command):
        return True
    return False


__all__ = ["BLACKLISTED_SHELL_PATTERNS", "RESTRICTED_PATH", "is_shell_blacklisted"]
