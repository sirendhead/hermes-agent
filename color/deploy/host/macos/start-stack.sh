#!/bin/bash
# Started at boot by the LaunchDaemon dev.color.hermes-stack (runs as user `hermes`, no GUI login needed).
# Starts every configured bot (bots/<bot-id>/ with its secrets in place). Idempotent: safe to run by hand as `hermes`.
set -euo pipefail
export HOME="/Users/hermes"
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
deploy="$HOME/color-hermes/repo/color/deploy"
. "$deploy/host/lib-env.sh"
envget() { kv_get "$deploy/.env" "$1"; }
data_root="$(envget HERMES_DATA_ROOT)"; data_root="${data_root:-/var/lib/color-hermes/bots}"
secrets_root="$(envget COLOR_HERMES_SECRETS_ROOT)"; secrets_root="${secrets_root:-$HOME/color-hermes/secrets}"

# Apple Silicon VM (vz = Apple Virtualization framework), native arm64. Starting a running VM is a no-op; to apply a new size, run
# `colima stop` and then this script. Each bot needs at most ~2.4 GB (hermes 2g + relay 256m + proxy 128m) and ~400 MB idle.
cpu="$(envget COLIMA_CPU)"; mem="$(envget COLIMA_MEMORY)"
colima start --arch aarch64 --vm-type vz --cpu "${cpu:-4}" --memory "${mem:-8}" --disk 40 --mount-type virtiofs

build="--build"   # build the shared images once, with the first bot
failed=0; started=0; slots=""
for env in "$deploy"/bots/*/bot.env; do
  [ -f "$env" ] || continue
  id="$(basename "$(dirname "$env")")"
  [ "$id" = "_example" ] && continue
  if [ ! -f "$secrets_root/$id/relay.env" ] || [ ! -f "$secrets_root/$id/hermes.env" ]; then
    echo "skip $id: secrets not installed in $secrets_root/$id" >&2; continue
  fi
  # VM-local data dir owned by the image UID (a virtiofs host mount would not give UID 10000 write access).
  if ! colima ssh -- sudo install -d -o 10000 -g 10000 -m 0700 "$data_root/$id"; then echo "bot $id: cannot create its data dir" >&2; failed=1; continue; fi
  if "$deploy/host/bot.sh" "$id" up -d $build; then started=$((started+1)); build=""; else echo "bot $id failed to start" >&2; failed=1; fi
  slots="$slots $(kv_get "$deploy/bots/$id/bot.env" BOT_SLOT)"
done
echo "started $started bot(s)"

# Best-effort backstop INSIDE the Colima VM (the docker bridges live there). Needs `nft` in the VM, see README. The generic
# "same internal bridge" rule is replaced by one exact rule per running bot, so no internal bridge may forward into another.
if colima ssh -- command -v nft >/dev/null 2>&1; then
  awk -v slots="$slots" '
    $0 == "    iifname \"brhi-*\" oifname \"brhi-*\" accept" {
      n = split(slots, s, " "); for (i = 1; i <= n; i++) printf "    iifname \"brhi-%s\" oifname \"brhi-%s\" accept\n", s[i], s[i]; next }
    { print }' "$deploy/host/nftables-egress.nft" | colima ssh -- sudo nft -f - || echo "nft backstop not loaded" >&2
fi
exit "$failed"
