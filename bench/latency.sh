#!/usr/bin/env bash
# Client-side latency of a deployed Kiwi: each read tool called over MCP, timed by curl from
# wherever this runs. Read-only; every call is audited like any other.
#
#   KIWI_TOKEN=<a kiwi:read token> bench/latency.sh <origin> [calls per tool] [out dir]
#
# Prints, per tool, p50 and p95 of the calls' total time (and the first call, which meets
# whatever isolate and object the deployment has then). With KIWI_SERVER_TIMING=on on the
# deployment, each call's Server-Timing header is kept in <out>/<tool>.timing, one per line,
# for the phases. The token is read from the environment and never printed.
set -euo pipefail

origin=${1:?usage: KIWI_TOKEN=... bench/latency.sh <origin> [calls] [out]}
calls=${2:-30}
out=${3:-$(mktemp -d)}
: "${KIWI_TOKEN:?set KIWI_TOKEN to a token with kiwi:read}"
mkdir -p "$out"

# Arguments of each tool (JSON), KIWI_BENCH_<TOOL> to change them. kiwi_read and kiwi_trace
# name an atom of the deployment's corpus, so they run only when KIWI_BENCH_READ and
# KIWI_BENCH_TRACE are set (for example '{"ids":["ADR-0001"]}' and '{"id":"ADR-0001"}').
search=${KIWI_BENCH_SEARCH:-'{"queries":["release process rollback"]}'}
read=${KIWI_BENCH_READ:-}
map=${KIWI_BENCH_MAP:-'{"depth":1}'}
trace=${KIWI_BENCH_TRACE:-}

# call <tool> <arguments>: one call; prints its total seconds, keeps its Server-Timing.
call() {
  local headers
  headers=$(mktemp)
  curl -sS -o /dev/null -D "$headers" -w '%{time_total}\n' -X POST "$origin/mcp" \
    -H "authorization: Bearer $KIWI_TOKEN" -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' -H 'mcp-protocol-version: 2025-06-18' \
    --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}"
  { grep -i '^server-timing:' "$headers" || true; } >>"$out/$1.timing"
  rm -f "$headers"
}

printf '%-12s %6s %8s %8s %8s\n' tool calls first p50 p95
for tool in kiwi_search kiwi_read kiwi_map kiwi_trace; do
  case $tool in
    kiwi_search) args=$search ;;
    kiwi_read) args=$read ;;
    kiwi_map) args=$map ;;
    kiwi_trace) args=$trace ;;
  esac
  [ -n "$args" ] || continue
  : >"$out/$tool.times"
  : >"$out/$tool.timing"
  for _ in $(seq "$calls"); do
    call "$tool" "$args" >>"$out/$tool.times"
  done
  first=$(head -n 1 "$out/$tool.times")
  sort -n "$out/$tool.times" | awk -v tool="$tool" -v first="$first" '
    { t[NR] = $1 }
    END {
      p50 = t[int(NR * 0.50 + 0.5)]; p95 = t[int(NR * 0.95 + 0.5)]
      printf "%-12s %6d %7.0fms %7.0fms %7.0fms\n", tool, NR, first * 1000, p50 * 1000, p95 * 1000
    }'
done
echo "raw times and Server-Timing headers: $out" >&2
