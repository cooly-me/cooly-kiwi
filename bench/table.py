#!/usr/bin/env python3
"""Print a `kiwi bench --json` report as Markdown tables (bench/run.sh)."""

import json
import sys


def main():
    with open(sys.argv[1], encoding="utf-8") as f:
        report = json.load(f)
    print(f"{report['atoms']:,} atoms, full build {report['full_build_ms']:,.0f} ms")
    print()
    print("| Mode | recall@5 | recall@10 | MRR | tokens / question | p50 ms | p95 ms | p99 ms | leaks |")
    print("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
    for m in report["modes"]:
        print(
            f"| {m['mode']} | {m['recall_at_5']:.3f} | {m['recall_at_10']:.3f} | {m['mrr']:.3f} "
            f"| {m['mean_tokens']:,.0f} | {m['p50_ms']:.3f} | {m['p95_ms']:.3f} | {m['p99_ms']:.3f} | {m['leaks']} |"
        )
    principals = report.get("principals", [])
    if principals:
        print()
        print("| Principal | Client | Channel | Checks | Leaks | Denied |")
        print("| --- | --- | --- | ---: | ---: | ---: |")
        for p in principals:
            print(
                f"| {p['principal']} | {p['client']} | {p['channel']} | {p['checks']} "
                f"| {len(p['leaks'])} | {len(p['denied'])} |"
            )
        for p in principals:
            for line in p["leaks"] + p["denied"]:
                print(f"- {p['principal']} through {p['client']}: {line}")
    for point in report.get("scale", []):
        print()
        print(
            f"scale: {point['atoms']:,} atoms, segments {point['segment_bytes'] / 1e6:.1f} MB, "
            f"build {point['build_ms'] / 1000:.1f} s, shard open {point['open_ms']:.2f} ms, "
            f"cold search {point['cold_search_ms']:.2f} ms, "
            f"peak shard heap {point['peak_shard_bytes'] / 2**20:.1f} MiB"
        )
        print()
        print("| Tool | p50 ms | p95 ms | bytes read / call |")
        print("| --- | ---: | ---: | ---: |")
        for name, t in point["tools"].items():
            print(f"| {name} | {t['p50_ms']:.3f} | {t['p95_ms']:.3f} | {t['bytes_read']:,.0f} |")


if __name__ == "__main__":
    main()
