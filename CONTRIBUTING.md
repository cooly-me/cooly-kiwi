# Contributing to Kiwi

Thank you for helping. The principles in [docs/design.md](docs/design.md#principles) settle
design arguments. For a larger change, open an issue first to agree on the approach.

## Repository layout

```text
crates/                  the engine, in Rust
  kiwi-core              ids, the knowledge model, the segment and manifest formats, text and dates
  kiwi-compile           Markdown to compiled documents, and their compile keys
  kiwi-policy            access declarations, principals.yaml, the Cedar gate, policy tests
  kiwi-index             the analyzer, BM25F postings, vectors, trigrams, keyed tables
  kiwi-lint              the lint rules and their dependency keys
  kiwi-engine            build planning, assembly and merges; shards and the query coordinator
  kiwi-wasm              wasm-bindgen bindings: a build module and a query module
  kiwi-cli               the native authoring CLI
host/packages/           the TypeScript host, a pnpm workspace
  ports                  the port interfaces, their shared logic over SQLite, conformance suites
  engine                 the engine interface the server calls, and a deterministic fake
  engine-wasm            builds, fetches and binds the engine's wasm modules
  server                 the platform-neutral server, and the suite every adapter runs it with
  adapter-cloudflare     the Worker entry, its Durable Objects, Workflow and queue consumer
  adapter-node           the Node entry: HTTP and stdio
  connect-client         both sides of the Kiwi Connect protocol, and the ForgeCredentials port
  cli                    the operator CLI, published as cooly-kiwi
apps/
  connect                Kiwi Connect, the Worker the Kiwi project runs
  site                   kiwi.cooly.me
skills/                  Agent Skills: kiwi-answer, kiwi-write, kiwi-author
bench/                   Kiwi-Bench: questions, principals, baselines, the catalogue generator
fixtures/acme-kb         the example corpus
deploy/node              the Node environment file and systemd unit
```

[docs/design.md](docs/design.md) explains how the parts work together.

## Development

You need Rust 1.95 or newer with the `wasm32-unknown-unknown` target, Node 22.5 or newer
with pnpm 10, and the wasm-bindgen CLI at the version `Cargo.lock` pins
(`cargo install wasm-bindgen-cli --version <it>`, or set `WASM_BINDGEN` to a binary).

The engine:

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
# Every engine crate builds for wasm32; the query module is kiwi-wasm without default features.
cargo clippy --target wasm32-unknown-unknown -p kiwi-core -p kiwi-compile -p kiwi-policy \
  -p kiwi-index -p kiwi-lint -p kiwi-engine -p kiwi-wasm -- -D warnings
cargo clippy --target wasm32-unknown-unknown -p kiwi-wasm --no-default-features -- -D warnings
```

The host and the apps:

```sh
pnpm install
pnpm --filter @kiwi/engine-wasm build    # the engine's wasm modules, from kiwi-wasm
pnpm lint && pnpm typecheck && pnpm test
pnpm --filter @kiwi/engine-wasm bench:memory
```

These are the commands CI runs ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).
`pnpm build` downloads the modules a release built instead of building them, so it works
only for engine sources a release has built.

## What every change keeps true

- **Library crates do no I/O.** Every crate but `kiwi-cli` builds for
  `wasm32-unknown-unknown` and never touches the file system, threads, sockets, a clock or
  randomness: the host hands the engine bytes and a synchronous block reader.
- **An incremental snapshot equals a fresh build.** The equivalence property test
  (`crates/kiwi-engine/tests/equivalence.rs`) builds random sequences of commits
  incrementally and fresh, requires the same snapshot, and requires every tool to answer
  byte for byte alike on the fresh build, on the incremental snapshot spread over shards at
  random, and on that snapshot merged. `PROPTEST_CASES=2000 cargo test --release -p
  kiwi-engine --test equivalence` runs it longer.
- **Hidden content changes nothing a caller receives.** The leak suites
  (`crates/kiwi-engine/tests/leak.rs` and `federation.rs`) rebuild the corpus without what
  each principal may not read and require every answer to stay the same. Anything that
  touches retrieval, ranking or tool output keeps them green.
- **Tool output is byte-stable** for a given snapshot and request: sorted lists, fixed
  field order, rounded scores, floats summed in a fixed order.
- **Adapters pass the conformance suites.** Each port in `host/packages/ports` has one
  (`src/conformance`); an adapter is complete when it passes them all. The server's suite
  (`host/packages/server/src/testing`) runs on both adapters over the real engine.
- **No mutable state at module scope** in `host/packages/*/src` and `apps/*/src`: one
  isolate or process serves many corpora and requests, so state lives on instances. The
  lint rule `kiwi/no-module-state` ([`eslint/no-module-state.js`](eslint/no-module-state.js))
  holds it: module-scope bindings are `const` with immutable initializers (literals,
  functions and classes, `Object.freeze` all the way down, zod schemas), static class
  fields are `readonly`, and static blocks are refused.
- **Calls between the Worker and its Durable Objects change by expand and contract.**
  Objects switch to new code lazily, so a release first reads a new call shape while still
  sending the current one, and only the next release sends it. `RPC_RELEASES`
  (`host/packages/ports/src/rpc.ts`) records what each release sends and reads, and a test
  holds every consecutive pair to reading what the other sends. A new operation is a new
  shape too: its actors answer it a release before any caller sends it, unless an older
  actor's `unknown operation` is an answer the caller can give as it is (the feature is not
  available yet; try again later), as `rotateToken`'s caller does. The operations 0.3.0
  (the first release) ships are the baseline, `RPC_V1_OPERATIONS`, those added since are
  `RPC_ADDED_OPERATIONS`, and a test holds the actors to both.

## Pull requests

- One topic per pull request; conventional commit messages (`feat(engine): …`,
  `fix(server): …`, `docs: …`).
- New behaviour comes with tests next to the code and, for anything a caller can observe,
  an integration test: `crates/kiwi-engine/tests` for builds and queries,
  `crates/kiwi-cli/tests` for the authoring CLI, the server's suite for tools.
- Public Rust items carry rustdoc; library code does not `unwrap()` on input.
- Before and after a change to ranking, retrieval, builds or serving, run the benchmark
  suite and report both outputs: `cargo build --release -p kiwi-cli && bench/run.sh`. It
  fails when a result falls behind `bench/baselines/` by more than the tolerances written
  there; update a baseline in the same pull request as a change that moves it on purpose.
  `cargo bench -p kiwi-engine --bench build` measures what one changed document costs.

## Reporting bugs

Open an issue with the commit, the command and its output. Report security issues,
including any permission leak, privately as [SECURITY.md](SECURITY.md) describes.

By contributing you agree that your contributions are licensed under the Apache License 2.0.
