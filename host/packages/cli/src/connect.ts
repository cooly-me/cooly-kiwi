import {
  fetchConnectMetadata,
  generateDeploymentKey,
  parseDeploymentOrigin,
  pollDeviceFlow,
  registerDeployment,
  startDeviceFlow,
} from "@kiwi/connect-client";
import { parse, positiveInteger } from "./args.js";
import {
  UsageError,
  dataDirOf,
  resolveTarget,
  secretPath,
  setSecret,
  setVars,
  wrangler,
} from "./deployment.js";
import { administeredInstallations, installationRepositories } from "./github.js";
import type { Io } from "./io.js";
import { waitForProof } from "./proof.js";
import { choose } from "./prompt.js";
import { residencyProblems } from "./residency.js";

/** The Kiwi project's Kiwi Connect. */
export const DEFAULT_CONNECT_URL = "https://connect.kiwi.cooly.me";

/** Where the shared GitHub App is installed. */
export const APP_INSTALL_URL = "https://github.com/apps/cooly-kiwi/installations/new";

/**
 * Whether `origin` is on a name RFC 2606 reserves for examples and tests (`example.com`,
 * `.org` and `.net`, and the `.example`, `.test`, `.invalid` and `.localhost` TLDs), as the
 * templates' placeholders are: no deployment is served there, so Connect must never
 * register one.
 */
export function reservedOrigin(origin: string): boolean {
  const host = new URL(origin).hostname.toLowerCase();
  const under = (name: string) => host === name || host.endsWith(`.${name}`);
  return (
    ["example.com", "example.org", "example.net"].some(under) ||
    ["example", "test", "invalid", "localhost"].some(under)
  );
}

export const CONNECT_HELP = `kiwi connect: register this deployment with Kiwi Connect

Proves with GitHub's device flow that you administer an installation of the Cooly Kiwi
App, gives the deployment a new key as KIWI_CONNECT_KEY_NEXT (Cloudflare: a Worker secret;
Node: <data dir>/secrets/KIWI_CONNECT_KEY_NEXT), sets the forge variables, waits until the
deployment answers /connect/verify with that key, registers its origin and public key with
Connect, and only then makes it KIWI_CONNECT_KEY. Until then the deployment keeps signing
with the key Connect knows.

Options:
  --origin <url>          the deployment's https origin (default: KIWI_ORIGIN)
  --platform <name>       cloudflare or node (default: from --env-file or wrangler.jsonc)
  --config <path>         the Worker's configuration (default: wrangler.jsonc here)
  --env-file <path>       Node: the environment file the process reads
  --data-dir <dir>        Node: the data directory (default: KIWI_DATA_DIR in the file)
  --installation <id>     the installation to register (default: chosen from yours)
  --repository <o/name>   the knowledge repository (default: chosen from the installation's)
  --connect-url <url>     Kiwi Connect (default: KIWI_CONNECT_URL, else ${DEFAULT_CONNECT_URL})
  --deploy                Cloudflare: run wrangler deploy once the variables are written
  --timeout <seconds>     how long to wait for the deployment to serve the key (default 900)`;

export async function connect(io: Io, args: readonly string[]): Promise<number> {
  const { values } = parse(args, {
    origin: { type: "string" },
    platform: { type: "string" },
    config: { type: "string" },
    "env-file": { type: "string" },
    "data-dir": { type: "string" },
    installation: { type: "string" },
    repository: { type: "string" },
    "connect-url": { type: "string" },
    deploy: { type: "boolean", default: false },
    timeout: { type: "string" },
  });
  const target = await resolveTarget(io, {
    platform: values.platform,
    config: values.config,
    envFile: values["env-file"],
  });
  const dataDir = target.kind === "node" ? dataDirOf(io, target, values["data-dir"]) : null;
  if (target.kind === "cloudflare") {
    const problems = residencyProblems((await io.readFile(target.config)) ?? "");
    if (problems.length > 0) {
      throw new UsageError(
        `the data jurisdiction of ${target.config} is not consistent:\n  - ${problems.join("\n  - ")}`,
      );
    }
  }
  const named = values.origin ?? target.vars.KIWI_ORIGIN;
  const origin = named === undefined ? null : parseDeploymentOrigin(named);
  if (origin === null || reservedOrigin(origin)) {
    throw new UsageError(
      "name the deployment's own https origin (on the default port, not a reserved example name): --origin https://kiwi.<your domain>",
    );
  }
  const timeoutMs = positiveInteger(values.timeout, "--timeout", 900) * 1000;
  const requested =
    values.installation === undefined
      ? null
      : positiveInteger(values.installation, "--installation", 0);

  const connectUrl = values["connect-url"] ?? target.vars.KIWI_CONNECT_URL ?? DEFAULT_CONNECT_URL;
  const metadata = await fetchConnectMetadata(connectUrl, (input, init) => io.fetch(input, init));
  const fetch = (input: Request | string | URL, init?: RequestInit) => io.fetch(input, init);

  const authorization = await startDeviceFlow({ clientId: metadata.client_id, fetch });
  io.err(`Open ${authorization.verificationUri} and enter the code ${authorization.userCode}`);
  await io.openBrowser(authorization.verificationUri);
  const githubToken = await pollDeviceFlow({
    clientId: metadata.client_id,
    authorization,
    fetch,
    clock: { now: () => io.now() },
    sleep: (ms) => io.sleep(ms),
  });

  const installations = await administeredInstallations(io, githubToken);
  if (installations.length === 0) {
    throw new UsageError(
      `you administer no installation of the Cooly Kiwi App: install it on the knowledge repository (${APP_INSTALL_URL}), then run kiwi connect again`,
    );
  }
  const installation =
    requested === null
      ? await choose(
          io,
          "installation",
          installations,
          (entry) =>
            `${entry.account.login} (${entry.type.toLowerCase()}, installation ${entry.id})`,
          "--installation <id>",
        )
      : installations.find((entry) => entry.id === requested);
  if (installation === undefined) {
    throw new UsageError(`installation ${requested} is not one you administer`);
  }
  const repositories = await installationRepositories(io, githubToken, installation.id);
  const wanted = values.repository ?? target.vars.KIWI_REPOSITORY;
  const repository =
    wanted !== undefined && repositories.includes(wanted)
      ? wanted
      : values.repository !== undefined
        ? null
        : await choose(io, "knowledge repository", repositories, (name) => name, "--repository");
  if (repository === null) {
    throw new UsageError(`the installation does not cover ${values.repository}`);
  }

  const key = await generateDeploymentKey();
  const forge = {
    KIWI_ORIGIN: origin,
    KIWI_FORGE: "connect",
    KIWI_CONNECT_URL: metadata.issuer,
    KIWI_INSTALLATION_ID: String(installation.id),
    KIWI_REPOSITORY: repository,
  };
  const privateJwk = JSON.stringify(key.privateJwk);
  // The new key goes in beside the registered one: /connect/verify proves it, while every
  // request to Connect keeps the key Connect knows until the registration succeeds.
  await setSecret(io, target, "KIWI_CONNECT_KEY_NEXT", privateJwk, dataDir);
  await setVars(io, target, forge);
  if (target.kind === "cloudflare") {
    io.err(
      `Set the Worker secret KIWI_CONNECT_KEY_NEXT and the forge variables in ${target.config}.`,
    );
    if (values.deploy) {
      await wrangler(io, target, ["deploy"]);
      io.err("Deployed the Worker.");
    } else {
      io.err(
        `Commit ${target.config} and push it (Workers Builds deploys it), or run npx wrangler deploy.`,
      );
    }
  } else if (dataDir !== null) {
    io.err(
      `Wrote the new key to ${secretPath(dataDir, "KIWI_CONNECT_KEY_NEXT")} and the forge variables to ${target.envFile}.`,
    );
    if (target.vars.KIWI_FORGE !== "connect") {
      io.err("Restart Kiwi so it reads the variables (for example: sudo systemctl restart kiwi).");
    }
  }

  io.err(`Waiting for ${origin} to answer /connect/verify with the new key…`);
  const proven = await waitForProof(
    io,
    {
      origin,
      connectIssuer: metadata.issuer,
      installationId: installation.id,
      publicJwk: key.publicJwk,
    },
    timeoutMs,
  );
  if (!proven) {
    io.err(
      `${origin} did not answer with the new key in time. Nothing is registered and the deployment keeps the key Connect knows; once it serves the variables, run kiwi connect again.`,
    );
    return 1;
  }
  let registration;
  try {
    registration = await registerDeployment({
      connectUrl: metadata.issuer,
      githubToken,
      registration: {
        installation_id: installation.id,
        url: origin,
        jwk: key.publicJwk,
        redirect_uris: [`${origin}/oauth/callback`],
      },
      fetch,
    });
  } catch (error) {
    io.err(
      `Connect refused the registration: ${error instanceof Error ? error.message : String(error)}. The deployment keeps the key Connect knows; run kiwi connect again once the cause is fixed.`,
    );
    return 1;
  }
  try {
    await setSecret(io, target, "KIWI_CONNECT_KEY", privateJwk, dataDir);
    if (target.kind === "node" && dataDir !== null) {
      await io.removeFile(secretPath(dataDir, "KIWI_CONNECT_KEY_NEXT"));
    }
  } catch (error) {
    io.err(
      `Connect registered the new key, but making it KIWI_CONNECT_KEY failed: ${error instanceof Error ? error.message : String(error)}. Requests to Connect are refused until it is set: run kiwi connect again, which registers another key.`,
    );
    return 1;
  }
  if (target.kind === "cloudflare") {
    // The new key is KIWI_CONNECT_KEY now; KIWI_CONNECT_KEY_NEXT goes, so no copy of the
    // private key stays behind. wrangler runs without a terminal, so it does not ask. A
    // leftover NEXT equal to the registered key is ignored by the deployment.
    try {
      await wrangler(io, target, ["secret", "delete", "KIWI_CONNECT_KEY_NEXT"]);
    } catch (error) {
      io.err(
        `The new key is registered and in use, but removing KIWI_CONNECT_KEY_NEXT failed: ${error instanceof Error ? error.message : String(error)}. Remove it with npx wrangler secret delete KIWI_CONNECT_KEY_NEXT.`,
      );
    }
  } else {
    io.err("Restart Kiwi so it signs requests to Connect with the new key.");
  }
  io.out(
    `Registered ${registration.url} for ${registration.account.login} (installation ${registration.installation_id}, key ${registration.kid}).`,
  );
  return 0;
}
