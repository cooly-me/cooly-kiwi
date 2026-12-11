import { join } from "node:path";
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
  NODE_KEY_FILE,
  UsageError,
  dataDirOf,
  resolveTarget,
  setSecret,
  setVars,
  wrangler,
} from "./deployment.js";
import { administeredInstallations, installationRepositories } from "./github.js";
import type { Io } from "./io.js";
import { waitForProof } from "./proof.js";
import { choose } from "./prompt.js";

/** The Kiwi project's Kiwi Connect. */
export const DEFAULT_CONNECT_URL = "https://connect.kiwi.cooly.me";

/** Where the shared GitHub App is installed. */
export const APP_INSTALL_URL = "https://github.com/apps/cooly-kiwi/installations/new";

/** The template's placeholder origin, which no deployment is served at. */
const PLACEHOLDER_ORIGIN = "https://kiwi.example.com";

export const CONNECT_HELP = `kiwi connect: register this deployment with Kiwi Connect

Proves with GitHub's device flow that you administer an installation of the Cooly Kiwi
App, gives the deployment a new key (Cloudflare: the Worker secret KIWI_CONNECT_KEY; Node:
<data dir>/${NODE_KEY_FILE}), sets the forge variables, waits until the deployment answers
/connect/verify with that key, and registers its origin and public key with Connect.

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
  const keyFile =
    target.kind === "node" ? join(dataDirOf(io, target, values["data-dir"]), NODE_KEY_FILE) : null;
  const named = values.origin ?? target.vars.KIWI_ORIGIN;
  const origin = named === undefined ? null : parseDeploymentOrigin(named);
  if (origin === null || origin === PLACEHOLDER_ORIGIN) {
    throw new UsageError(
      "name the deployment's https origin (on the default port): --origin https://kiwi.example.org",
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
  if (target.kind === "cloudflare") {
    await setSecret(io, target, "KIWI_CONNECT_KEY", privateJwk);
    await setVars(io, target, forge);
    io.err(`Set the Worker secret KIWI_CONNECT_KEY and the forge variables in ${target.config}.`);
    if (values.deploy) {
      await wrangler(io, target, ["deploy"]);
      io.err("Deployed the Worker.");
    } else {
      io.err(
        `Commit ${target.config} and push it (Workers Builds deploys it), or run npx wrangler deploy.`,
      );
    }
  } else if (keyFile !== null) {
    await io.writePrivateFile(keyFile, `${privateJwk}\n`);
    await setVars(io, target, forge);
    io.err(`Wrote the key to ${keyFile} and the forge variables to ${target.envFile}.`);
    io.err("Restart Kiwi so it reads them (for example: sudo systemctl restart kiwi).");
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
      `${origin} did not answer with the new key in time. Once it is deployed, run kiwi connect again.`,
    );
    return 1;
  }
  const registration = await registerDeployment({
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
  io.out(
    `Registered ${registration.url} for ${registration.account.login} (installation ${registration.installation_id}, key ${registration.kid}).`,
  );
  return 0;
}
