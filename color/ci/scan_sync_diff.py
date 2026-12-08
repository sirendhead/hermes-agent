#!/usr/bin/env python3
"""Color IOC check for an upstream sync import.

Usage: python3 -I scan_sync_diff.py <base-sha> <head-sha>

Reads ONLY git objects (git diff / git show); it never imports, builds or runs any of the
code under review. The workflow runs this file from the trusted base commit (color-hermes),
never from the snapshot being reviewed.

Exit 1 when a HIGH finding exists (the gate fails and a human must look); MEDIUM findings are
printed for the reviewer but do not fail the gate.
"""
from __future__ import annotations

import re
import subprocess
import sys

HIGH, MEDIUM = "HIGH", "MEDIUM"

# Patterns on ADDED lines. Kept narrow on purpose: each HIGH one is a known install-time or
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
    (HIGH, "workflow-change", re.compile(r"^\.github/")),
    (HIGH, "python-startup-hook", re.compile(r"(\.pth|(^|/)(sitecustomize|usercustomize)\.py)$")),
    (MEDIUM, "build-or-install-hook", re.compile(r"(^|/)(setup\.py|setup\.cfg|pyproject\.toml|package\.json|Dockerfile[^/]*|Makefile|install\.(sh|ps1)|hermes_bootstrap\.py)$")),
    (MEDIUM, "lockfile", re.compile(r"(^|/)(uv\.lock|package-lock\.json|pnpm-lock\.yaml|poetry\.lock|requirements[^/]*\.txt|flake\.lock)$")),
]

BINARY_EXT = re.compile(r"\.(exe|dll|so|dylib|bin|pyc|whl|jar|node|msi|scr)$", re.I)
SCRIPT_EXT = re.compile(r"\.(bat|cmd|ps1|vbs|sh)$", re.I)
# Hermes ships its own threat-detection code and tests, which quote IOC strings on purpose.
# Line rules in these paths are reported as MEDIUM, never HIGH.
FIXTURE_PATHS = re.compile(r"^(tests?/|.*/tests?/|approval/detection/|approval/threat_patterns\.py$)")
NPM_HOOK = re.compile(r'"(preinstall|install|postinstall|prepare)"\s*:', re.I)


def git(*args: str) -> str:
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True, errors="replace").stdout


_base_cache: dict[str, str] = {}


def base_text(base: str, path: str) -> str:
    if path not in _base_cache:
        try:
            _base_cache[path] = git("show", f"{base}:{path}")
        except subprocess.CalledProcessError:
            _base_cache[path] = ""
    return _base_cache[path]


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__)
        return 2
    base, head = sys.argv[1], sys.argv[2]
    findings: list[tuple[str, str, str]] = []

    # --raw shows modes, so symlinks (120000) are visible.
    raw =git("diff", "--raw", "--no-renames", base, head)
    changed: list[str] = []
    for entry in raw.splitlines():
        meta, _, path = entry.partition("\t")
        parts = meta.split()
        if len(parts) < 5:
            continue
        new_mode, status = parts[1], parts[4]
        if status == "D":
            continue
        changed.append(path)
        if new_mode == "120000":
            findings.append((HIGH, "symlink", path))
        if BINARY_EXT.search(path):
            findings.append((HIGH, "binary-artifact", path))
        elif SCRIPT_EXT.search(path) and status == "A":
            findings.append((MEDIUM, "new-script", path))
        for sev, name, rx in PATH_RULES:
            if rx.search(path):
                findings.append((sev, name, path))

    diff = git("diff", "--no-renames", "-U0", "--no-color", base, head)
    current = "?"
    for line in diff.splitlines():
        if line.startswith("+++ "):
            current = line[6:] if line.startswith("+++ b/") else line[4:]
            continue
        if not line.startswith("+") or line.startswith("+++"):
            continue
        added = line[1:]
        for sev, name, rx in LINE_RULES:
            if rx.search(added):
                # HIGH only when the technique is NEW to this file (absent from the base version)
                # and the file is not a detection rule or a test fixture.
                if sev == HIGH and (FIXTURE_PATHS.search(current) or rx.search(base_text(base, current))):
                    sev = MEDIUM
                findings.append((sev, name, f"{current}: {added.strip()[:160]}"))
        if current.endswith("package.json") and NPM_HOOK.search(added):
            findings.append((HIGH, "npm-lifecycle-script", f"{current}: {added.strip()[:160]}"))

    # De-duplicate, HIGH first.
    seen: set[tuple[str, str, str]] = set()
    ordered = sorted(findings, key=lambda f: (f[0] != HIGH, f[1], f[2]))
    high = 0
    print(f"Color IOC check: {len(changed)} files added/changed between {base[:12]} and {head[:12]}")
    for f in ordered:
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
