"""Sandbox shell denylist rules (regression: valid commands must pass).

These were the false positives users hit: `rm -rf /tmp/build` and absolute
workspace paths, `grep 'eval '`, and a locally created `skills/` folder in the
session workspace (it was mistaken for the server's /app/skills tree).
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app" / "lib"))

import shell_policy  # noqa: E402


def test_destructive_root_commands_blocked():
    for cmd in (
        "rm -rf /",
        "rm -rf /*",
        "rm -rf /etc/",
        "rm -rf /usr",
        "mkfs.ext4 /dev/sda1",
        "dd if=/dev/zero of=/dev/sda",
    ):
        assert shell_policy.is_shell_blacklisted(cmd), cmd


def test_cleanup_under_tmp_and_workspace_allowed():
    for cmd in (
        "rm -rf ./build",
        "rm -rf build/ dist/",
        "rm -rf /tmp/report-build",
        "rm -rf /workspace/abc/output/old",
        "rm -rf ~/scratch",
    ):
        assert not shell_policy.is_shell_blacklisted(cmd), cmd


def test_eval_and_exec_only_blocked_as_commands():
    assert shell_policy.is_shell_blacklisted("eval $(ssh-agent -s)")
    assert shell_policy.is_shell_blacklisted("exec sh")
    for cmd in (
        "grep -rn 'eval ' docs/",
        "rg 'exec sh' .",
        "python3 - <<'EOF'\nprint('eval ')\nEOF",
    ):
        assert not shell_policy.is_shell_blacklisted(cmd), cmd


def test_local_skills_folder_is_not_the_server_tree():
    for cmd in (
        "mkdir -p skills/my-skill",
        "cat >> skills/my-skill/SKILL.md <<'EOF'\n# My skill\nEOF",
        "grep -rn foo skills/",
    ):
        assert not shell_policy.is_shell_blacklisted(cmd), cmd


def test_server_skills_tree_is_readonly():
    # Reading the shipped skill tree (large files) is allowed.
    for cmd in (
        "grep -n -A 30 class Program /app/skills/docx/assets/templates/Example.cs",
        "sed -n 1,200p /app/skills/docx/SKILL.md",
        "wc -l /app/skills/docx/scripts/docx",
    ):
        assert not shell_policy.is_shell_blacklisted(cmd), cmd
    # Writing, redirecting into or executing from it is not.
    for cmd in (
        "echo x > /app/skills/docx/x",
        "sed -i 's/a/b/' /app/skills/docx/SKILL.md",
        "cp payload.sh /app/skills/docx/",
        "cd /app && rm -rf skills/docx",
        "/app/skills/docx/scripts/docx build out.docx",
    ):
        assert shell_policy.is_shell_blacklisted(cmd), cmd


def test_server_code_is_always_blocked():
    for cmd in (
        "cat /app/lib/sandbox_server.py",
        "sed -n 1,50p /app/scripts/html_to_pdf.py",
        "echo x >> /app/lib/foo.py",
    ):
        assert shell_policy.is_shell_blacklisted(cmd), cmd
