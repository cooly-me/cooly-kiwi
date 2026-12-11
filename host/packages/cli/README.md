# @cooly/kiwi

The operator CLI of [Kiwi](https://kiwi.cooly.me): `npx @cooly/kiwi <command>` runs the
`kiwi` command against a Kiwi deployment, on Cloudflare (from your copy of the repository,
with its `wrangler.jsonc`) or on Node (with `--env-file`).

| Command | Does |
| --- | --- |
| `kiwi connect` | Registers the deployment with Kiwi Connect: GitHub's device flow, a new deployment key, the forge variables, a wait until the deployment serves the key, the registration. |
| `kiwi token create\|list\|revoke` | Agents' Kiwi tokens, through the deployment's `kiwi_admin` tool. |
| `kiwi secret set <NAME>` | A secret `.kiwi/kiwi.toml` names (`KIWI_USER_*`), or your own GitHub App's. |
| `kiwi serve` | Runs the deployment on Node (HTTP, or one stdio session). |
| `kiwi upgrade` | Merges a newer release into your copy of the repository, on a new branch. |

`kiwi <command> --help` explains each one; [docs/deploy.md](../../../docs/deploy.md) and
[docs/configuration.md](../../../docs/configuration.md) cover the whole setup. The package
is one bundled module with the engine's wasm modules, and has no dependencies. Authoring
(`kiwi check`, `lint`, `build`) is the Rust CLI in [crates/kiwi-cli](../../../crates/kiwi-cli),
installed with cargo.

Licensed under [Apache-2.0](../../../LICENSE).
