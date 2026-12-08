# Color overlay for the Hermes Agent fork

This fork began as a place to **learn patterns** from NousResearch/Hermes-Agent (operator decision
2026-08-11). **Decision change, 2026-12-08 (ace-desktop#1339; host retargeted to a Mac mini and the LLM to the color-llm gateway the same day):** Hermes may run as an ACE external bot, but
**only on one dedicated host (a Mac mini; a Linux VPS is a supported variant)**, over the `socket_relay` transport (the box dials out; no inbound port), as a research
and memory assistant with no shell and no file-write tools. It still never runs on a machine that holds secrets
(developer machines, shared servers). The fork has to stay current with upstream without letting upstream code act
on this repository.

## What Color owns

Only two paths. They are never imported from upstream:

- `.github/`: CODEOWNERS and Color's own workflows (`color-*.yml`). Upstream's workflow files and
  `dependabot.yml` are **deleted** from this fork (they were also disabled first). Several of them
  run code from a pull request with a write token (for example `ci.yaml` runs the PR's
  `scripts/ci/classify_changes.py`), and the sync opens pull requests, so they must not exist here.
  Do not add them back.
- `color/`: this README, `ci/scan_sync_diff.py` (the IOC check), `ace-relay/` and `deploy/` (below) and `UPSTREAM` (the last imported
  upstream commit and tag, written by the sync). Its first value is the baseline: the last
  upstream `main` commit the old auto-merge brought in (2026-12-07). Every import must descend
  from the commit recorded there.

  - `color/ace-relay/`: the adapter between ACE's `socket_relay` WebSocket and Hermes' OpenAI-compatible
    `api_server`. Node 22, no runtime dependencies, tests against a mock relay and a mock Hermes
    (`cd color/ace-relay && npm test`; Hermes is never started by the tests).
  - `color/deploy/`: the deploy kit (Mac mini runbook, VPS variant). `compose.yaml` (Hermes pinned to a commit, api_server only, plus the adapter and an egress
    proxy), the locked `hermes/config.yaml`, the egress allowlist and nftables backstop (Linux or inside the Colima VM), `host/macos/` (LaunchDaemon + start script), `.env.example` (names only), and
    `README.md`, the operator runbook (Mac bootstrap, search provider choice, registration, secrets from Vault labels, revoke, pilot checklist).

After the first gated import, every other path equals upstream at the commit named in
`color/UPSTREAM`. Do not edit upstream
files here. A Color change that must touch upstream code goes in a separate branch and is
written down in this README.

## How upstream gets in

`.github/workflows/color-sync-upstream.yml` runs weekly (and on manual dispatch):

1. It picks the newest **stable, immutable** upstream GitHub Release (`vX.Y.Z`, not a
   prerelease) whose publish time, recorded by GitHub, is at least **72 hours old** (manual runs
   too). An immutable release locks its tag, so that time really dates the commit; the fetched tag
   must equal the commit the release names. Canary releases and `main` are
   never imported. It never goes backwards and refuses history that does not descend from the
   last import.
2. It builds **one snapshot commit** on top of `color-hermes`: the upstream tree at that tag,
   with `.github/` and `color/` kept as Color's. No upstream history and no upstream workflow
   file is pushed, so the sync token needs **no `workflows` permission**.
3. It pushes `sync/upstream-<tag>` (never force-pushed) and opens a PR into `color-hermes`.
4. The `color/security-gate` status runs without executing any upstream code:
   - the Color IOC check, run from the trusted base commit;
   - gitleaks on a bare clone (the import's own gitleaks config and allow comments are ignored);
   - osv-scanner on every lockfile git lists, each passed explicitly, with a trusted config. It
     fails closed: on any scanner error, on a lockfile missing from the report, and on any known
     vulnerability that is new compared with the base.
   Scanner binaries are pinned and checksum-verified, and actions are pinned by SHA. The scan job
   is read-only; a separate job with no checkout publishes the status on the exact snapshot SHA.
5. **A human merges.** Nothing merges automatically. Before merging, read every HIGH finding and
   the "high-risk paths" list in the PR body: dependency and lock files, installers, `tools/`,
   `approval/`, `plugins/` and `.pth` files.

A HIGH finding means a line using that technique is new in that file, for example a new read of
browser login stores or a new pipe-to-shell. Only test files under `tests/` are downgraded (not
`conftest.py`); Hermes' own detection code in `approval/` is production code and is flagged too. It is not proof of malware.
If the reviewer accepts it, an admin merges past the failed gate and writes why in the PR.

## Rules

- Never re-add a broad personal access token. The sync uses a GitHub App installed **only on this
  repo**: Contents R/W, Pull requests R/W, Metadata R, **no Workflows**. Repo variable
  `SYNC_APP_CLIENT_ID`, repo secret `SYNC_APP_KEY`.
- Never add upstream workflows back. The only workflows here are Color's `color-*.yml`.
- `color-hermes` is protected: PR required, code-owner review (stale approvals dismissed, the most
  recent push must be approved), the `color/security-gate` status (source: GitHub Actions)
  required, no force-push. `main` and `upstream-main` are frozen (the old mirror is not updated any more).
- Run Hermes only through `color/deploy` on the dedicated host. Do not run Hermes from this checkout on a machine that holds secrets. Its defaults are unsafe
  for shared use: local terminal backend, `smart` approvals, in-process plugins, adoption of
  external logins, lazy installs, a non-strict gateway.
