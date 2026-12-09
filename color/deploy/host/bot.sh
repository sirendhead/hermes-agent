#!/bin/bash
# Run docker compose for ONE bot:   host/bot.sh <bot-id> <compose args...>
#   host/bot.sh pilot up -d        host/bot.sh pilot ps        host/bot.sh pilot logs -f ace-relay
# Reads color/deploy/.env (host-wide roots) then bots/<bot-id>/bot.env (BOT_SLOT, ACE_ALLOWED_CHANNEL_IDS). BOT_ID is always the folder
# name (exported here, so it wins over any value in a file). Refuses a missing/empty persona, a bad slot, or a slot another bot uses.
set -euo pipefail
deploy="$(cd "$(dirname "$0")/.." && pwd)"
die() { echo "bot.sh: $*" >&2; exit 2; }
id="${1:-}"; [ $# -gt 0 ] && shift
[[ "$id" =~ ^[a-z0-9][a-z0-9-]{0,23}$ ]] || die "usage: bot.sh <bot-id: a-z 0-9 -, max 24> <compose args...>"
dir="$deploy/bots/$id"
[ -f "$dir/bot.env" ] || die "missing $dir/bot.env (copy bots/_example)"
[ -s "$dir/SOUL.md" ] || die "missing or empty $dir/SOUL.md (the bot's persona)"
[ "$(wc -c < "$dir/SOUL.md")" -le 16384 ] || die "SOUL.md over 16 KB"
slot_of() { sed -n 's/^BOT_SLOT=\([0-9]*\)[[:space:]]*$/\1/p' "$1" | tail -1; }
slot="$(slot_of "$dir/bot.env")"
[[ "$slot" =~ ^[0-9]+$ ]] && [ "$slot" -ge 1 ] && [ "$slot" -le 250 ] || die "BOT_SLOT in $dir/bot.env must be 1-250"
for other in "$deploy"/bots/*/bot.env; do
  [ "$other" = "$dir/bot.env" ] && continue
  case "$other" in */_example/*) continue ;; esac
  [ "$(slot_of "$other")" = "$slot" ] && die "BOT_SLOT $slot is also used by $(basename "$(dirname "$other")")"
done
args=(--project-directory "$deploy" -f "$deploy/compose.yaml")
[ -f "$deploy/.env" ] && args+=(--env-file "$deploy/.env")
args+=(--env-file "$dir/bot.env")
export BOT_ID="$id" BOT_SLOT="$slot"
exec docker compose "${args[@]}" "$@"
