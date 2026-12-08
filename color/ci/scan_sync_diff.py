#!/usr/bin/env python3
"""Color IOC check for an upstream sync import.

Usage: python3 -I scan_sync_diff.py <base-sha> <head-sha>

Reads ONLY git objects (git diff / git cat-file); it never imports, builds or runs any of the
code under review, and the import's .gitattributes cannot hide content (blobs are read with
git cat-file, which applies no attributes, textconv or filters). The workflow runs this file from the trusted base commit (color-hermes),
never from the snapshot being reviewed.

A line rule is HIGH when the technique occurs MORE often in the new version of a file than in the
old one (so a new occurrence is caught even when the file already had one), outside the few
detection/test fixture paths. Exit 1 when any HIGH finding exists; MEDIUM findings are printed for
the reviewer but do not fail the gate.
"""
from __future__ import annotations

import re
import subprocess
import sys

HIGH, MEDIUM = "HIGH", "MEDIUM"

# Patterns on ADDED content. Kept narrow on purpose: each HIGH one is a known install-time or
# exfiltration technique, not a style rule.
LINE_RULES: list[tuple[str, str, re.Pattern[str]]] = [
    (HIGH, "decode-then-exec", re.compile(r"(exec|eval)\s*\(\s*(base64|codecs|zlib|marshal|bytes\.fromhex|__import__\(\s*['\"](base64|zlib|marshal))", re.I)),
    (HIGH, "pipe-to-shell", re.compile(r"(curl|wget|iwr|Invoke-WebRequest)[^\n|]*\|\s*(ba|z)?sh\b|\|\s*iex\b", re.I)),
    (HIGH, "exfil-endpoint", re.compile(r"discord(app)?\.com/api/webhooks|api\.telegram\.org/bot|pastebin\.com|transfer\.sh|ngrok\.(io|app)|webhook\.site|requestbin|pipedream\.net|oast\.(fun|pro|live)|interact\.sh", re.I)),
    (HIGH, "credential-store-read", re.compile(r"\.ssh/id_|\.aws/credentials|\.npmrc|\.pypirc|Login Data|Cookies\.sqlite|Local State['\"]|keychain-db|\.git-credentials|gh/hosts\.yml", re.I)),
    (HIGH, "crypto-wallet", re.compile(r"wallet\.dat|Exodus|MetaMask|electrum/wallets|solana/id\.json", re.I)),
    (MEDIUM, "dynamic-code", re.compile(r"\b(exec|eval)\s*\(\s*(compile|requests|urllib|httpx)|__import__\(\s*['\"](subprocess|socket|ctypes)", re.I)),
    (MEDIUM, "long-blob", re.compile(r"['\"][A-Za-z0-9+/=]{400,}['\"]")),
    (MEDIUM, "raw-ip-url", re.compile(r"https?://\d{1,3}(\.\d{1,3}){3}(:\d+)?/")),
]

# Path rules on ADDED or MODIFIED files.
PATH_RULES: list[tuple[str, str, re.Pattern[str]]] = [
    (HIGH, "workflow-change", re.compile(r"^\.github/", re.I)),
    (HIGH, "python-startup-hook", re.compile(r"(\.pth|(^|/)(sitecustomize|usercustomize)\.py)$", re.I)),
    (MEDIUM, "build-or-install-hook", re.compile(r"(^|/)(setup\.py|setup\.cfg|pyproject\.toml|package\.json|Dockerfile[^/]*|Makefile|install\.(sh|ps1)|hermes_bootstrap\.py|\.gitattributes)$", re.I)),
    (MEDIUM, "lockfile", re.compile(r"(^|/)(uv\.lock|package-lock\.json|pnpm-lock\.yaml|poetry\.lock|requirements[^/]*\.txt|flake\.lock)$", re.I)),
]

BINARY_EXT = re.compile(r"\.(exe|dll|so|dylib|bin|pyc|whl|jar|node|msi|scr)$", re.I)
SCRIPT_EXT = re.compile(r"\.(bat|cmd|ps1|vbs|sh)$", re.I)
NPM_HOOK = re.compile(r'"(preinstall|install|postinstall|prepare)"\s*:', re.I)
# Hermes ships its own threat-detection rules and tests, which quote IOC strings on purpose.
# Only these exact places are downgraded to MEDIUM (top-level tests/, the detection rules).
FIXTURE_PATHS = re.compile(r"^(tests/|approval/detection/|approval/threat_patterns\.py$)")
# Removing a guard is as dangerous as adding malware.
SECURITY_FILES = re.compile(r"^(?!tests/)(approval/|.*(file_safety|url_safety|redact|sandbox)[^/]*\.py$)")
OVERLAY_ALIAS = re.compile(r"^(\.github|color)(/|$)", re.I)

# Content is read with cat-file (no attributes, textconv or filters apply); --raw -z never quotes.
GIT = ["git"]


def git_bytes(*args: str) -> bytes:
    return subprocess.run([*GIT, *args], check=True, capture_output=True).stdout


class Blobs:
    """One `git cat-file --batch` process for every blob (one git call per file is far too slow)."""

    def __init__(self) -> None:
        self.proc = subprocess.Popen([*GIT, "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def text(self, sha: str) -> str:
        if not sha or set(sha) == {"0"}:
            return ""
        assert self.proc.stdin and self.proc.stdout
        self.proc.stdin.write(sha.encode() + b"\n")
        self.proc.stdin.flush()
        header = self.proc.stdout.readline().split()
        if len(header) != 3 or header[1] != b"blob":
            raise SystemExit(f"cannot read blob {sha}: {header!r}")
        data = self.proc.stdout.read(int(header[2]))
        self.proc.stdout.read(1)  # trailing newline
        return data.decode("utf-8", "replace")


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__)
        return 2
    base, head = sys.argv[1], sys.argv[2]
    findings: list[tuple[str, str, str]] = []

    # --raw -z: NUL-separated, paths never quoted. Entry = ":<m1> <m2> <s1> <s2> <status>\0<path>\0".
    raw = git_bytes("diff", "--raw", "-z", "--no-renames", "--no-abbrev", base, head).split(b"\0")
    entries: list[tuple[str, str, str, str, str, str]] = []
    i = 0
    while i + 1 < len(raw):
        meta = raw[i].decode()
        path = raw[i + 1].decode("utf-8", "replace")
        i += 2
        if not meta.startswith(":"):
            continue
        old_mode, new_mode, old_sha, new_sha, status = meta[1:].split()
        entries.append((old_mode, new_mode, old_sha, new_sha, status[0], path))

    blobs = Blobs()
    added_names = {p.rsplit("/", 1)[-1] for *_, st, p in entries if st == "A"}
    changed = 0
    for old_mode, new_mode, old_sha, new_sha, status, path in entries:
        if status == "D":
            if SECURITY_FILES.search(path):
                moved = path.rsplit("/", 1)[-1] in added_names
                findings.append((MEDIUM if moved else HIGH, "security-file-moved" if moved else "security-file-removed", path))
            continue
        changed += 1
        if OVERLAY_ALIAS.search(path) and not re.match(r"^(\.github|color)(/|$)", path):
            findings.append((HIGH, "overlay-case-alias", path))
        if new_mode == "160000":
            findings.append((HIGH, "gitlink-submodule", path))
            continue
        if new_mode == "120000":
            findings.append((HIGH, "symlink", path))
            continue
        if BINARY_EXT.search(path):
            findings.append((HIGH, "binary-artifact", path))
        elif SCRIPT_EXT.search(path) and status == "A":
            findings.append((MEDIUM, "new-script", path))
        for sev, name, rx in PATH_RULES:
            if rx.search(path):
                findings.append((sev, name, path))

        new_text = blobs.text(new_sha)
        old_text = blobs.text(old_sha) if status != "A" else ""
        fixture = bool(FIXTURE_PATHS.search(path))
        for sev, name, rx in LINE_RULES:
            new_hits = rx.findall(new_text)
            if len(new_hits) <= len(rx.findall(old_text)):
                continue  # no new occurrence of this technique in this file
            level = MEDIUM if (sev == HIGH and fixture) else sev
            sample = next((ln.strip()[:160] for ln in new_text.splitlines() if rx.search(ln) and ln not in old_text), "")
            findings.append((level, name, f"{path}: {sample}"))
        if path.endswith("package.json") and len(NPM_HOOK.findall(new_text)) > len(NPM_HOOK.findall(old_text)):
            findings.append((HIGH, "npm-lifecycle-script", path))

    seen: set[tuple[str, str, str]] = set()
    high = 0
    print(f"Color IOC check: {changed} files added/changed between {base[:12]} and {head[:12]}")
    for f in sorted(findings, key=lambda f: (f[0] != HIGH, f[1], f[2])):
        if f in seen:
            continue
        seen.add(f)
        high += f[0] == HIGH
        print(f"[{f[0]}] {f[1]}: {f[2]}")
    if high:
        print(f"\n{high} HIGH finding(s). A human must review each one before this import merges.")
        return 1
    print("\nNo HIGH findings.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
