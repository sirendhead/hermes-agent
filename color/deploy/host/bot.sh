#!/bin/bash
# Run docker compose for ONE bot:   host/bot.sh <bot-id> <compose args...>
#   host/bot.sh pilot up -d        host/bot.sh pilot ps        host/bot.sh pilot logs -f ace-relay
# bot.sh is the only way to run compose here. It reads color/deploy/.env (host roots) and bots/<bot-id>/bot.env itself, accepts only
# known keys, validates every value, and exports exactly the variables compose.yaml interpolates (the shell environment and any other
# key in either file cannot change which bot's data, secrets, project, image or channels are used). The project is pinned with -p.
set -euo pipefail
deploy="$(cd "$(dirname "$0")/.." && pwd)"
. "$deploy/host/lib-env.sh"
die() { echo "bot.sh: $*" >&2; exit 2; }
id="${1:-}"; [ $# -gt 0 ] && shift
[[ "$id" =~ ^[a-z0-9][a-z0-9-]{0,23}$ ]] || die "usage: bot.sh <bot-id: a-z 0-9 -, max 24> <compose args...>"
dir="$deploy/bots/$id"; host_env="$deploy/.env"
[ -f "$dir/bot.env" ] || die "missing $dir/bot.env (copy bots/_example)"
[ -s "$dir/SOUL.md" ] || die "missing or empty $dir/SOUL.md (the bot's persona)"
[ "$(wc -c < "$dir/SOUL.md")" -le 16384 ] || die "SOUL.md over 16 KB"
kv_check "$dir/bot.env" 'BOT_SLOT|ACE_ALLOWED_CHANNEL_IDS'
kv_check "$host_env" 'HERMES_DATA_ROOT|COLOR_HERMES_SECRETS_ROOT|ACE_ENGINE_URL|HERMES_COMMIT|COLIMA_CPU|COLIMA_MEMORY'

slot="$(kv_get "$dir/bot.env" BOT_SLOT)"
[[ "$slot" =~ ^[1-9][0-9]{0,2}$ ]] && [ "$slot" -le 250 ] || die "BOT_SLOT in $dir/bot.env must be 1-250 (no leading zero)"
chans="$(kv_get "$dir/bot.env" ACE_ALLOWED_CHANNEL_IDS)"
[[ "$chans" =~ ^(\*|[A-Za-z0-9_-]+(,[A-Za-z0-9_-]+)*)$ ]] || die "ACE_ALLOWED_CHANNEL_IDS in $dir/bot.env: comma-separated channel ids (or * for a throwaway test)"
data_root="$(kv_get "$host_env" HERMES_DATA_ROOT)"; data_root="${data_root:-/srv/color-hermes/bots}"
secrets_root="$(kv_get "$host_env" COLOR_HERMES_SECRETS_ROOT)"; secrets_root="${secrets_root:-/etc/color-hermes}"
for p in "$data_root" "$secrets_root"; do [[ "$p" =~ ^/[A-Za-z0-9._/-]*$ && "$p" != *..* ]] || die "root path must be absolute, no '..': $p"; done
engine="$(kv_get "$host_env" ACE_ENGINE_URL)"; engine="${engine:-https://studio.colorverse.dev}"
[[ "$engine" =~ ^https://[A-Za-z0-9.-]+$ ]] || die "ACE_ENGINE_URL must be https://<host>"
commit="$(kv_get "$host_env" HERMES_COMMIT)"
[ -z "$commit" ] || [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || die "HERMES_COMMIT must be a full 40-hex commit"

# A slot shared with another bot would put two bots on one subnet: refuse anything that creates or starts containers.
case "${1:-}" in up|create|start|restart|run)
  for other in "$deploy"/bots/*/bot.env; do
    [ "$other" = "$dir/bot.env" ] && continue
    case "$other" in */_example/*) continue ;; esac
    [ "$(kv_get "$other" BOT_SLOT)" = "$slot" ] && die "BOT_SLOT $slot is also used by $(basename "$(dirname "$other")")"
  done ;;
esac
# `config` without --quiet prints the resolved env_file values, i.e. the secrets.
if [ "${1:-}" = config ]; then case " $* " in *" -q "*|*" --quiet "*|*" --services "*|*" --volumes "*) ;; *) die "use 'config --quiet' (plain config prints secrets)";; esac; fi

unset COMPOSE_PROJECT_NAME COMPOSE_FILE COMPOSE_PROFILES COMPOSE_ENV_FILES COMPOSE_PATH_SEPARATOR
export BOT_ID="$id" BOT_SLOT="$slot" ACE_ALLOWED_CHANNEL_IDS="$chans" HERMES_DATA_ROOT="$data_root" COLOR_HERMES_SECRETS_ROOT="$secrets_root" ACE_ENGINE_URL="$engine"
if [ -n "$commit" ]; then export HERMES_COMMIT="$commit"; else unset HERMES_COMMIT; fi
# --env-file /dev/null: compose must not read .env itself (bot.sh already did, strictly).
exec docker compose -p "hermes-$id" --project-directory "$deploy" -f "$deploy/compose.yaml" --env-file /dev/null "$@"
