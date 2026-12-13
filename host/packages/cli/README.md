# cooly-kiwi

The operator CLI of [Kiwi](https://kiwi.cooly.me), the `kiwi` command, run against a Kiwi
deployment on Cloudflare (from your copy of the repository, with its `wrangler.jsonc`) or on
Node (with `--env-file`). Every release attaches the package as `cooly-kiwi.tgz`, so npx
runs it straight from the release:

```sh
npx https://github.com/cooly-me/cooly-kiwi/releases/latest/download/cooly-kiwi.tgz <command>
```

`kiwi` below means that command. A pre-release is run from its own tag
(`https://github.com/cooly-me/cooly-kiwi/releases/download/v0.3.0-rc.1/cooly-kiwi.tgz`), and
in a clone `pnpm kiwi <command>` builds and runs this package. Each release also attaches the
same tarball under its versioned name, `cooly-kiwi-<version>.tgz`, with its SHA-256 in
`SHA256SUMS`.

| Command | Does |
| --- | --- |
| `kiwi connect` | Registers the deployment with Kiwi Connect: GitHub's device flow, a new deployment key, the forge variables, a wait until the deployment serves the key, the registration. |
| `kiwi token create\|rotate\|list\|revoke` | Agents' Kiwi tokens: issued through the deployment's `kiwi_admin` tool (several agents in one sign-in), and rotated by the agent with no sign-in. |
| `kiwi secret set <NAME>` | A secret `.kiwi/kiwi.toml` names (`KIWI_USER_*`), your own GitHub App's, or on Node a storage or model key. |
| `kiwi serve` | Runs the deployment on Node (HTTP, or one stdio session). |
| `kiwi upgrade` | Merges a newer release into your copy of the repository, on a new branch. |

`kiwi <command> --help` explains each one; [docs/deploy.md](../../../docs/deploy.md) and
[docs/configuration.md](../../../docs/configuration.md) cover the whole setup. The package
is one bundled module with the engine's wasm modules, and has no dependencies. Authoring
(`kiwi check`, `lint`, `build`) is the native CLI in [crates/kiwi-cli](../../../crates/kiwi-cli),
which each release also attaches for Linux and macOS.

Licensed under [Apache-2.0](../../../LICENSE).
