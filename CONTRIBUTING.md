# Contributing to Kiwi

Thank you for helping. The principles in [docs/design.md](docs/design.md) (Markdown in
Git is the source of truth, compile instead of serve, tokens are the unit, governance
before retrieval, a microkernel with plugins, every answer pinned to a snapshot) decide
design arguments. For a larger change, open an issue first to agree on the approach.

## Development

Requirements: Rust 1.95 or newer with the `wasm32-unknown-unknown` target, and Git.

```sh
cargo build
cargo test --workspace                # unit, integration and equivalence tests
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all --check
# Every engine crate builds for wasm32; the bindings are kiwi-wasm.
cargo clippy --target wasm32-unknown-unknown -p kiwi-core -p kiwi-compile -p kiwi-policy \
  -p kiwi-index -p kiwi-lint -p kiwi-engine -p kiwi-wasm -- -D warnings
cargo build --release --target wasm32-unknown-unknown -p kiwi-wasm
```

Library crates (everything but `kiwi-cli`) never touch the file system, threads,
sockets, a clock or randomness: the host hands them bytes and a block reader. The
equivalence property test (`crates/kiwi-engine/tests/equivalence.rs`) builds random
commit sequences incrementally and fresh and requires the same snapshot;
`PROPTEST_CASES=2000 cargo test --release -p kiwi-engine --test equivalence` runs it
longer; it also requires every tool to answer byte for byte alike on the fresh build,
the incremental snapshot spread over shards at random and that snapshot merged. The leak
suites (`crates/kiwi-engine/tests/leak.rs`, `federation.rs`) rebuild the corpus without
what each principal may not read and require every answer to stay the same. The build bench measures what one changed document costs at 10,000 and 100,000
atoms: `cargo bench -p kiwi-engine --bench build`.

The TypeScript host and apps are a pnpm workspace (`pnpm install`, `pnpm lint`,
`pnpm typecheck`, `pnpm test`). The host binds the engine's wasm build module, which
`pnpm --filter @kiwi/engine-wasm build` makes from `kiwi-wasm` before the host is typechecked
or tested: it needs the `wasm32-unknown-unknown` target and the wasm-bindgen CLI at the
version `Cargo.lock` pins (`cargo install wasm-bindgen-cli --version <it>`, or
`WASM_BINDGEN=<path>`).

## Pull requests

- One topic per pull request; conventional commit messages (`feat(core): ...`,
  `fix(mcp): ...`, `docs: ...`).
- New behaviour comes with tests next to the code and, for anything a caller can
  observe, an integration test (`crates/kiwi-engine/tests` for builds,
  `crates/kiwi-cli/tests` for the CLI).
- Anything that touches builds must keep the equivalence test green: an incremental
  snapshot is the same as a fresh build of the same commit.
- Anything that touches retrieval, ranking or tool output must keep the leak suites
  green: hidden content may not change a single byte of what a principal receives.
- Tool output must stay byte-stable for a given snapshot and request (sorted lists,
  fixed field order, rounded scores).
- Public items carry rustdoc; library code does not `unwrap()` on input.
- Run the benchmark suite before and after changes to ranking, retrieval, builds or
  serving, and report both outputs: `cargo build --release -p kiwi-cli && bench/run.sh`
  (a few minutes). It fails when a result falls behind `bench/baselines/` by more than
  the tolerances written there; update a baseline in the same pull request as a change
  that moves it on purpose.

## Reporting bugs

Open an issue with the commit, the command and its output. Report security issues
(including any permission leak) privately as described in [SECURITY.md](SECURITY.md).

By contributing you agree that your contributions are licensed under the Apache
License 2.0.
