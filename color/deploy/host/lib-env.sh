# Sourced by bot.sh and macos/start-stack.sh. Reads KEY=VALUE files strictly: one key per line, no quotes, no inline comments;
# blank lines and full-line `#` comments are skipped. kv_get <file> <key> prints the last value (trimmed) or nothing.
kv_get() {
  [ -f "$1" ] || return 0
  sed -n "s/^[[:space:]]*$2[[:space:]]*=[[:space:]]*\(.*[^[:space:]]\)[[:space:]]*$/\1/p" "$1" | tail -1
  return 0
}
# kv_check <file> <allowed-key-regex>: fails (exit 2) on any line that is not blank, a comment, or an allowed KEY=VALUE without quotes/#.
kv_check() {
  [ -f "$1" ] || return 0
  local bad
  bad="$(grep -nvE "^[[:space:]]*(#.*)?$|^[[:space:]]*($2)[[:space:]]*=[^\"'#]*$" "$1" | head -1 || true)"
  [ -z "$bad" ] || { echo "$1: line not allowed (only $2, no quotes or inline #): ${bad%%=*}" >&2; exit 2; }
}
