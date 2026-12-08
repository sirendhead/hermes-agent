#!/usr/bin/env python3
"""Color IOC check for an upstream sync import.

Usage: python3 -I scan_sync_diff.py <base-sha> <head-sha>

Reads ONLY git objects (git diff --raw / git cat-file); it never imports, builds or runs any of
the code under review. The import's .gitattributes cannot hide content: blobs are read with
`git cat-file --batch`, which applies no attributes, textconv or filters. The workflow runs this
file from the trusted base commit (color-hermes), never from the snapshot being reviewed.

A line rule fires when a line matching it is NEW in that file, compared by line content and
multiplicity, so a replaced line is caught even when the file already had a match. HIGH rules are
downgraded to MEDIUM only in test files under the top-level tests/ (never conftest.py or
__init__.py, which run on import). Exit 1 when any HIGH finding exists; MEDIUM findings are
printed for the reviewer but do not fail the gate.
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
from collections import Counter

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
    (HIGH, "workflow-change", re.compile(r"^\.github/", re.I)),
    (HIGH, "python-startup-hook", re.compile(r"(\.pth|(^|/)(sitecustomize|usercustomize)\.py)$", re.I)),
    (MEDIUM, "build-or-install-hook", re.compile(r"(^|/)(setup\.py|setup\.cfg|pyproject\.toml|package\.json|Dockerfile[^/]*|Makefile|install\.(sh|ps1)|hermes_bootstrap\.py|\.gitattributes|\.gitmodules)$", re.I)),
    (MEDIUM, "lockfile", re.compile(r"(^|/)(uv\.lock|[^/]*package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|poetry\.lock|requirements[^/]*\.txt|flake\.lock)$", re.I)),
    # `pm install` downloads and runs what pm/lock.json pins; no scanner understands it, so a human must.
    (HIGH, "pm-download-pins", re.compile(r"^pm/lock\.json$")),
]

BINARY_EXT = re.compile(r"\.(exe|dll|so|dylib|bin|pyc|whl|jar|node|msi|scr)$", re.I)
SCRIPT_EXT = re.compile(r"\.(bat|cmd|ps1|vbs|sh)$", re.I)
# Test files quote IOC strings on purpose; production code (including approval/detection) does not
# get this exemption.
FIXTURE_PATHS = re.compile(r"^tests/(?!(.*/)?(conftest|__init__)\.py$)")
# Removing a guard is as dangerous as adding malware.
SECURITY_FILES = re.compile(r"^(?!tests/)(approval/|.*(file_safety|url_safety|redact|sandbox)[^/]*\.py$)")
OVERLAY = re.compile(r"^(\.github|color)(/|$)")
OVERLAY_ANY_CASE = re.compile(r"^(\.github|color)(/|$)", re.I)
NPM_LIFECYCLE = ("preinstall", "install", "postinstall", "prepare", "preprepare", "postprepare", "prepublish",
                 "predependencies", "dependencies", "postdependencies")
# Executable text that must decode reliably, or the gate fails.
EXEC_TEXT_EXT = re.compile(r"\.(py|sh|bash|ps1|psm1|psd1|bat|cmd|vbs|js|mjs|cjs|ts|rb|pl)$", re.I)
# Shell (\) and PowerShell (`) line continuations, blanked with same-length padding so match
# offsets still point at the original text.
CONTINUATION = re.compile(r"[\\`]\r?\n")
GITLINK, SYMLINK = "160000", "120000"


def git_bytes(*args: str) -> bytes:
    return subprocess.run(["git", *args], check=True, capture_output=True).stdout


BOMS = (
    (b"\xff\xfe\x00\x00", "utf-32-le"), (b"\x00\x00\xfe\xff", "utf-32-be"),
    (b"\xef\xbb\xbf", "utf-8-sig"), (b"\xff\xfe", "utf-16-le"), (b"\xfe\xff", "utf-16-be"),
)


def decode(data: bytes) -> tuple[str, bool]:
    for bom, enc in BOMS:
        if data.startswith(bom):
            try:
                return data.decode(enc), True
            except UnicodeDecodeError:
                return data.decode(enc, "replace"), False
    if b"\x00" not in data:
        return data.decode("utf-8", "replace"), True
    # BOM-less UTF-16 (NUL in every other byte), otherwise binary-like.
    for enc, zeros in (("utf-16-le", data[1::2]), ("utf-16-be", data[0::2])):
        if len(data) % 2 == 0 and zeros.count(0) > 0.9 * len(zeros):
            try:
                return data.decode(enc), True
            except UnicodeDecodeError:
                pass
    return data.decode("utf-8", "replace"), False


class Blobs:
    """One `git cat-file --batch` process for every blob (one git call per file is far too slow)."""

    def __init__(self) -> None:
        self.proc = subprocess.Popen(["git", "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def text(self, sha: str) -> tuple[str, bool]:
        """(text, reliable). BOM-declared encodings are honoured; NUL-bearing data that is not
        UTF-16 is reported as unreliable."""
        if not sha or set(sha) == {"0"}:
            return "", True
        assert self.proc.stdin and self.proc.stdout
        self.proc.stdin.write(sha.encode() + b"\n")
        self.proc.stdin.flush()
        header = self.proc.stdout.readline().split()
        if len(header) != 3 or header[1] != b"blob":
            raise SystemExit(f"cannot read blob {sha}: {header!r}")
        size = int(header[2])
        data = self.proc.stdout.read(size)
        if len(data) != size or self.proc.stdout.read(1) != b"\n":
            raise SystemExit(f"short read for blob {sha}")
        return decode(data)

    def close(self) -> None:
        assert self.proc.stdin
        self.proc.stdin.close()
        if self.proc.wait() != 0:
            raise SystemExit("git cat-file --batch failed")


def npm_hook_changes(old_text: str, new_text: str) -> list[str]:
    """Lifecycle scripts that are new or whose command changed."""

    def hooks(text: str) -> dict[str, str] | None:
        if not text.strip():
            return {}
        try:
            scripts = json.loads(text).get("scripts") or {}
        except (ValueError, AttributeError):
            return None
        if not isinstance(scripts, dict):
            return None
        return {k: str(v) for k, v in scripts.items() if k in NPM_LIFECYCLE}

    old, new = hooks(old_text), hooks(new_text)
    if new is None:
        return ["unparseable package.json"]
    old = old or {}
    return [f"{k}: {v[:120]}" for k, v in new.items() if old.get(k) != v]


def match_spans(text: str, rx: re.Pattern[str]) -> Counter[str]:
    """Whitespace-normalised full source lines covering each match of rx."""
    spans: Counter[str] = Counter()
    joined = CONTINUATION.sub(lambda c: " " * len(c.group(0)), text)
    for m in rx.finditer(joined):
        start = text.rfind("\n", 0, m.start()) + 1
        end = text.find("\n", m.end())
        spans[" ".join(text[start:len(text) if end < 0 else end].split())] += 1
    return spans


def parse_raw(base: str, head: str) -> list[tuple[str, str, str, str, str, str]]:
    # --raw -z: NUL-separated, paths never quoted. Entry = ":<m1> <m2> <s1> <s2> <status>\0<path>\0".
    # --ignore-submodules=none so the import's .gitmodules cannot hide a gitlink.
    raw = git_bytes("diff", "--raw", "-z", "--no-renames", "--no-abbrev", "--ignore-submodules=none", base, head).split(b"\0")
    entries = []
    i = 0
    while i + 1 < len(raw):
        meta = raw[i].decode()
        path = raw[i + 1].decode("utf-8", "replace")
        i += 2
        if not meta.startswith(":"):
            continue
        old_mode, new_mode, old_sha, new_sha, status = meta[1:].split()
        entries.append((old_mode, new_mode, old_sha, new_sha, status[0], path))
    return entries


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__)
        return 2
    base, head = sys.argv[1], sys.argv[2]
    findings: list[tuple[str, str, str]] = []
    entries = parse_raw(base, head)
    # A deleted file counts as moved only when identical content is added elsewhere.
    added_blobs = {e[3] for e in entries if e[4] == "A"}
    blobs = Blobs()
    changed = 0
    for old_mode, new_mode, old_sha, new_sha, status, path in entries:
        if status == "D":
            if SECURITY_FILES.search(path):
                moved = old_mode != GITLINK and old_sha in added_blobs
                findings.append((MEDIUM, "security-file-moved", path) if moved else (HIGH, "security-file-removed", path))
            continue
        changed += 1
        if OVERLAY_ANY_CASE.search(path) and not OVERLAY.search(path):
            findings.append((HIGH, "overlay-case-alias", path))
        if new_mode == GITLINK:
            findings.append((HIGH, "gitlink-submodule", path))
            continue
        if new_mode == SYMLINK:
            findings.append((HIGH, "symlink", path))
            continue
        if BINARY_EXT.search(path):
            findings.append((HIGH, "binary-artifact", path))
        elif SCRIPT_EXT.search(path) and status == "A":
            findings.append((MEDIUM, "new-script", path))
        for sev, name, rx in PATH_RULES:
            if rx.search(path):
                findings.append((sev, name, path))

        new_text, reliable = blobs.text(new_sha)
        if not reliable and EXEC_TEXT_EXT.search(path):
            findings.append((HIGH, "undecodable-script", path))
        # A gitlink replaced by a file has no old blob: scan the new file in full.
        old_text = blobs.text(old_sha)[0] if status != "A" and old_mode not in (GITLINK, SYMLINK) else ""
        fixture = bool(FIXTURE_PATHS.search(path))
        for sev, name, rx in LINE_RULES:
            # Matches are found on the whole blob (a call split across lines still matches) and
            # compared as multisets of the source-line spans that contain them.
            hits = list((match_spans(new_text, rx) - match_spans(old_text, rx)).elements())
            if not hits:
                continue
            level = MEDIUM if (sev == HIGH and fixture) else sev
            more = f" (+{len(hits) - 1} more)" if len(hits) > 1 else ""
            findings.append((level, name, f"{path}: {hits[0][:160]}{more}"))
        if path.endswith("package.json"):
            for hook in npm_hook_changes(old_text, new_text):
                findings.append((HIGH, "npm-lifecycle-script", f"{path}: {hook}"))
    blobs.close()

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
