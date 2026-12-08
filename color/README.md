# Color overlay for the Hermes Agent fork

This fork exists to **learn patterns** from NousResearch/Hermes-Agent (operator decision
2026-08-11, reaffirmed 2026-12-08). Nothing here runs Hermes for Color. The fork has to stay
current with upstream without letting upstream code act on this repository.

## What Color owns

Only two paths. They are never imported from upstream:

- `.github/`: workflows, CODEOWNERS, actions. Upstream's workflows are **disabled** at the
  repository level. Do not re-enable them: they are scheduled release and publishing jobs for
  NousResearch, not for us.
- `color/`: this README, `ci/scan_sync_diff.py` (the IOC check) and `UPSTREAM` (the last imported
  upstream commit and tag, written by the sync).

Every other path equals upstream at the commit named in `color/UPSTREAM`. Do not edit upstream
files here. A Color change that must touch upstream code goes in a separate branch and is
written down in this README.

## How upstream gets in

`.github/workflows/color-sync-upstream.yml` runs weekly (and on manual dispatch):

1. It picks the newest **stable** upstream tag (`vX.Y.Z`) that is at least **72 hours old**.
   Canary tags and `main` are never imported automatically. It never goes backwards.
2. It builds **one snapshot commit** on top of `color-hermes`: the upstream tree at that tag,
   with `.github/` and `color/` kept as Color's. No upstream history and no upstream workflow
   file is pushed, so the sync token needs **no `workflows` permission**.
3. It pushes `sync/upstream-<tag>` and opens a PR into `color-hermes`.
4. The `color/security-gate` status runs without executing any upstream code:
   - the Color IOC check, run from the trusted base commit;
   - gitleaks on the imported change;
   - osv-scanner, which fails on known vulnerabilities that are new compared with the base.
   Scanner binaries are pinned and checksum-verified, and actions are pinned by SHA.
5. **A human merges.** Nothing merges automatically. Before merging, read every HIGH finding and
   the "high-risk paths" list in the PR body: dependency and lock files, installers, `tools/`,
   `approval/`, `plugins/` and `.pth` files.

A HIGH finding means the technique is new to that file, for example a new read of browser login
stores or a new pipe-to-shell outside the detection code and tests. It is not proof of malware.
If the reviewer accepts it, an admin merges past the failed gate and writes why in the PR.

## Rules

- Never re-add a broad personal access token. The sync uses a GitHub App installed **only on this
  repo**: Contents R/W, Pull requests R/W, Metadata R, **no Workflows**. Repo variable
  `SYNC_APP_CLIENT_ID`, repo secret `SYNC_APP_KEY`.
- Never re-enable upstream workflows. Color workflows are named `color-*.yml`.
- `color-hermes` is protected: PR required, code-owner review, the `color/security-gate` status
  required, no force-push. `main` and `upstream-main` are frozen (the old mirror is not updated any more).
- Do not run Hermes from this checkout on a machine that holds secrets. Its defaults are unsafe
  for shared use: local terminal backend, `smart` approvals, in-process plugins, adoption of
  external logins, lazy installs, a non-strict gateway.
