#!/usr/bin/env bash
# The Kiwi benchmark suite: search quality per mode, latency, bytes read and shard
# memory per tool at synthetic scale points. Separate from `cargo test`; a few minutes.
#
#   bench/run.sh [--kiwi <binary>] [--out <dir>]
#
# Suites (each a `kiwi bench` run of the native CLI, its JSON in <out>/<suite>.json, its
# table on stdout):
#
#   acme           the example corpus (48 questions, 7 principals), BM25 and vectors
#                  from the deterministic `hash` embedder, plus synthetic scale points
#                  of 100,000 and 250,000 atoms on one shard; checked against
#                  bench/baselines/acme.toml
#   catalogue      10,000 one-record documents with planted near-duplicates, generated
#                  by bench/catalogue.py (seed 7, 200 questions); checked against
#                  bench/baselines/catalogue.toml
#
# Exits non-zero when a suite leaks or falls behind its baseline by more than the
# tolerances in its baseline file.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
kiwi=${KIWI:-$root/target/release/kiwi}
out=$root/target/bench
while [ $# -gt 0 ]; do
  case $1 in
    --kiwi) kiwi=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    *) echo "usage: bench/run.sh [--kiwi <binary>] [--out <dir>]" >&2; exit 2 ;;
  esac
done
[ -x "$kiwi" ] || { echo "no kiwi binary at $kiwi (cargo build --release -p kiwi-cli)" >&2; exit 2; }
mkdir -p "$out"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
status=0

# suite <name> <kiwi bench arguments…>: one run, its JSON kept, its table printed.
suite() {
  local name=$1
  shift
  echo "== $name"
  if ! "$kiwi" bench "$@" --json > "$out/$name.json"; then
    status=1
  fi
  if [ -s "$out/$name.json" ]; then
    python3 "$root/bench/table.py" "$out/$name.json"
  fi
  echo
}

cd "$root"
suite acme fixtures/acme-kb --embedder hash --synthetic 100000 --synthetic 250000 \
  --baseline bench/baselines/acme.toml

python3 bench/catalogue.py "$work/catalogue" --items 10000 --questions 200 --seed 7 > /dev/null
suite catalogue "$work/catalogue" --embedder hash \
  --questions "$work/catalogue/bench/questions.yaml" \
  --principals "$work/catalogue/bench/principals.yaml" \
  --baseline bench/baselines/catalogue.toml
exit $status
