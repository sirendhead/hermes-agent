#!/bin/bash
# Started at boot by the LaunchDaemon dev.color.hermes-stack (runs as user `hermes`, no GUI login needed).
# Idempotent: safe to run by hand as `hermes`.
set -euo pipefail
export HOME="/Users/hermes"
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
repo="$HOME/color-hermes/repo/color/deploy"

# Apple Silicon VM (vz = Apple Virtualization framework) so every image runs as arm64. Starting an already-running VM is a no-op.
colima start --arch aarch64 --vm-type vz --cpu 2 --memory 4 --disk 40 --mount-type virtiofs

cd "$repo"
docker compose up -d --build

# Best-effort backstop INSIDE the Colima VM (the docker bridges live there). Needs `nft` in the VM, see README.
if colima ssh -- command -v nft >/dev/null 2>&1; then
  colima ssh -- sudo nft -f - < "$repo/host/nftables-egress.nft" || echo "nft backstop not loaded" >&2
fi
