#!/usr/bin/env bash
# Run ON THE HOST that runs the stack, as the user that runs docker compose (macOS: the `hermes` user; Linux VPS: root via sudo).
# Reads NAME=value lines on stdin and writes $COLOR_HERMES_SECRETS_ROOT/<bot-id>/<target>.env, owner-only (0600; dirs 0700).
#   macOS:  COLOR_HERMES_SECRETS_ROOT=/Users/hermes/color-hermes/secrets
#   Linux:  /etc/color-hermes (the default)
# Usage:  ./install-secrets.sh <bot-id> relay|hermes   < lines
# Only allowlisted names are accepted; values are never echoed, logged or placed on a command line.
set -euo pipefail
umask 077
root="${COLOR_HERMES_SECRETS_ROOT:-/etc/color-hermes}"
bot="${1:-}"; target="${2:-}"
[[ "$bot" =~ ^[a-z0-9][a-z0-9-]{0,23}$ ]] || { echo "usage: $0 <bot-id> relay|hermes" >&2; exit 2; }
dir="$root/$bot"
search='TAVILY_API_KEY|EXA_API_KEY|FIRECRAWL_API_KEY|PARALLEL_API_KEY|PERPLEXITY_API_KEY|BRAVE_SEARCH_API_KEY|KEENABLE_API_KEY'
case "$target" in
  relay)  allowed='^(ACE_RELAY_TOKEN|HERMES_API_KEY)$' ;;
  hermes) allowed="^(API_SERVER_KEY|HERMES_COLORLLM_KEY|$search)\$" ;;
  *) echo "usage: $0 <bot-id> relay|hermes" >&2; exit 2 ;;
esac
# Never follow a symlink: a linked bot dir could point at another bot's secrets.
[ ! -L "$root" ] && [ ! -L "$dir" ] || { echo "refusing: $root or $dir is a symlink" >&2; exit 1; }
mkdir -p "$dir"; chmod 0700 "$root" "$dir"
[ ! -L "$dir/$target.env" ] || { echo "refusing: $dir/$target.env is a symlink" >&2; exit 1; }
tmp="$(mktemp "$dir/.new.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
n=0
while IFS= read -r line || [ -n "$line" ]; do
  [ -z "$line" ] && continue
  name="${line%%=*}"; value="${line#*=}"
  if ! [[ "$name" =~ $allowed ]] || [ -z "$value" ] || [[ "$value" == *$'\r'* ]]; then
    echo "rejected a line (name not allowed for '$target', empty value, or CR in value)" >&2; exit 1
  fi
  printf '%s=%s\n' "$name" "$value" >> "$tmp"; n=$((n+1))
done
[ "$n" -gt 0 ] || { echo "no input" >&2; exit 1; }
chmod 0600 "$tmp"
mv -f "$tmp" "$dir/$target.env"; trap - EXIT
echo "wrote $dir/$target.env ($n variables)"
