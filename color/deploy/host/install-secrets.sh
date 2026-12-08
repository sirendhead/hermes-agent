#!/usr/bin/env bash
# Run ON THE BOX as root. Reads NAME=value lines on stdin and writes /etc/color-hermes/<target>.env (root:root 0600).
# Usage:  sudo ./install-secrets.sh relay|hermes   < lines
# Only allowlisted names are accepted; values are never echoed, logged or placed on a command line.
set -euo pipefail
umask 077
target="${1:-}"
case "$target" in
  relay)  allowed='^(ACE_RELAY_TOKEN|HERMES_API_KEY)$' ;;
  hermes) allowed='^(API_SERVER_KEY|HERMES_MODEL_API_KEY|TAVILY_API_KEY|EXA_API_KEY|FIRECRAWL_API_KEY)$' ;;
  *) echo "usage: $0 relay|hermes" >&2; exit 2 ;;
esac
install -d -m 0700 -o root -g root /etc/color-hermes
tmp="$(mktemp /etc/color-hermes/.new.XXXXXX)"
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
chown root:root "$tmp"; chmod 0600 "$tmp"
mv -f "$tmp" "/etc/color-hermes/$target.env"; trap - EXIT
echo "wrote /etc/color-hermes/$target.env ($n variables)"
