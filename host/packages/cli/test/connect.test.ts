import { answerVerification, publicOf, type Registration } from "@kiwi/connect-client";
import type { JWK } from "jose";
import { describe, expect, it } from "vitest";
import { readVars } from "../src/jsonc.js";
import { parseEnvFile } from "../src/envfile.js";
import { runCli } from "../src/main.js";
import { FakeIo, json, on } from "./fake-io.js";

const CONNECT = "https://connect.example";
const ORIGIN = "https://kiwi.acme.test";
const CONFIG = `// The Worker.
{
  "name": "kiwi",
  // Set by kiwi connect.
  "vars": {
    "KIWI_ORIGIN": "${ORIGIN}",
    "KIWI_FORGE": "none",
    "KIWI_CONNECT_URL": "${CONNECT}",
    "KIWI_REPOSITORY": "acme/knowledge",
  },
  "r2_buckets": [{ "binding": "KIWI_BLOBS", "bucket_name": "kiwi-blobs" }],
}
`;

const METADATA = {
  issuer: CONNECT,
  client_id: "Iv1.connect",
  jwks_uri: `${CONNECT}/.well-known/jwks.json`,
  login_endpoint: `${CONNECT}/login`,
  token_endpoint: `${CONNECT}/token`,
  audit_endpoint: `${CONNECT}/audit`,
  registration_endpoint: `${CONNECT}/register`,
  signal_path: "/connect/signal",
  verify_path: "/connect/verify",
  permissions: {},
  token_permissions: {},
};

const INSTALLATIONS = [
  { id: 101, account: { id: 7, login: "alice", type: "User" } },
  { id: 202, account: { id: 900, login: "acme", type: "Organization" } },
  { id: 303, account: { id: 901, login: "other", type: "Organization" } },
];

interface World {
  readonly io: FakeIo;
  readonly registrations: unknown[];
  /** The key the deployment serves, once it is deployed. */
  served: () => { key: JWK; installation: number } | null;
}

/** Kiwi Connect, GitHub and the deployment, answering through the fake `Io`. */
function world(io: FakeIo): World {
  const registrations: unknown[] = [];
  let polls = 0;
  let verifies = 0;
  const state: World = { io, registrations, served: () => null };
  io.routes = [
    on("GET", `${CONNECT}/.well-known/kiwi-connect`, () => json(METADATA)),
    on("POST", "https://github.com/login/device/code", () =>
      json({
        device_code: "dev-code",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5,
      }),
    ),
    on("POST", "https://github.com/login/oauth/access_token", async (request) => {
      expect(await request.json()).toMatchObject({ client_id: "Iv1.connect" });
      polls += 1;
      return json(polls < 2 ? { error: "authorization_pending" } : { access_token: "ghu_user" });
    }),
    on("GET", "https://api.github.com/user", () => json({ id: 7, login: "alice" })),
    on("GET", "https://api.github.com/user/installations?*", () =>
      json({ total_count: 3, installations: INSTALLATIONS }),
    ),
    on("GET", "https://api.github.com/user/memberships/orgs/acme", () =>
      json({ state: "active", role: "admin", organization: { id: 900 } }),
    ),
    on("GET", "https://api.github.com/user/memberships/orgs/other", () =>
      json({ message: "Not Found" }, 404),
    ),
    on("GET", "https://api.github.com/user/installations/101/repositories?*", () =>
      json({ repositories: [{ full_name: "alice/notes" }] }),
    ),
    on("GET", "https://api.github.com/user/installations/202/repositories?*", () =>
      json({ repositories: [{ full_name: "acme/knowledge" }, { full_name: "acme/site" }] }),
    ),
    on("POST", `${ORIGIN}/connect/verify`, async (request) => {
      verifies += 1;
      const served = state.served();
      // The first answers come before the new configuration is deployed.
      if (served === null || verifies < 3) return new Response(null, { status: 404 });
      return answerVerification(request, {
        connectUrl: CONNECT,
        deploymentUrl: ORIGIN,
        privateJwk: served.key,
        installationIds: [served.installation],
        clock: { now: () => io.now() },
      });
    }),
    on("POST", `${CONNECT}/register`, async (request) => {
      expect(request.headers.get("authorization")).toBe("Bearer ghu_user");
      const body = (await request.json()) as Record<string, unknown>;
      registrations.push(body);
      const registration: Registration = {
        installation_id: body.installation_id as number,
        url: body.url as string,
        kid: "kid-1",
        redirect_uris: body.redirect_uris as string[],
        account: { login: "acme", type: "Organization" },
        registered_by: { id: 7, login: "alice" },
        registered_at: "2026-12-12T00:00:00Z",
      };
      return json(registration, 201);
    }),
  ];
  return state;
}

function cli(io: FakeIo, args: string[]): Promise<number> {
  return runCli(io, args, {
    version: "0.3.0",
    runNode: () => Promise.reject(new Error("not served here")),
  });
}

describe("kiwi connect", () => {
  it("registers a Cloudflare deployment once it proves the key the Worker secret holds", async () => {
    const io = new FakeIo();
    io.files.set("/work/wrangler.jsonc", CONFIG);
    const state = world(io);
    let secret: string | null = null;
    io.runner = (command, args, options) => {
      expect(command).toBe("npx");
      expect(args).toEqual([
        "wrangler",
        "secret",
        "put",
        "KIWI_CONNECT_KEY",
        "--config",
        "/work/wrangler.jsonc",
      ]);
      secret = options.input ?? null;
      return { code: 0, stdout: "", stderr: "" };
    };
    state.served = () => {
      const vars = readVars(io.files.get("/work/wrangler.jsonc") ?? "");
      return secret === null || vars.KIWI_FORGE !== "connect"
        ? null
        : { key: JSON.parse(secret) as JWK, installation: Number(vars.KIWI_INSTALLATION_ID) };
    };

    expect(await cli(io, ["connect", "--installation", "202"])).toBe(0);

    expect(io.errors).toContain("enter the code ABCD-1234");
    expect(io.opened).toEqual(["https://github.com/login/device"]);
    const config = io.files.get("/work/wrangler.jsonc") ?? "";
    expect(config).toContain("// Set by kiwi connect.");
    expect(config).toContain('"r2_buckets": [{ "binding": "KIWI_BLOBS"');
    expect(readVars(config)).toEqual({
      KIWI_ORIGIN: ORIGIN,
      KIWI_FORGE: "connect",
      KIWI_CONNECT_URL: CONNECT,
      KIWI_REPOSITORY: "acme/knowledge",
      KIWI_INSTALLATION_ID: "202",
    });
    const privateJwk = JSON.parse(secret ?? "{}") as JWK;
    expect(typeof privateJwk.d).toBe("string");
    expect(state.registrations).toEqual([
      {
        installation_id: 202,
        url: ORIGIN,
        jwk: expect.objectContaining(publicOf(privateJwk)),
        redirect_uris: [`${ORIGIN}/oauth/callback`],
      },
    ]);
    expect(io.stdout.join("\n")).toContain(`Registered ${ORIGIN} for acme`);
    // The private key went to wrangler's standard input only.
    expect(io.stdout.join("\n") + io.errors).not.toContain(String(privateJwk.d));
  });

  it("writes a Node deployment's key into its data directory and its forge into the env file", async () => {
    const io = new FakeIo();
    io.files.set("/work/kiwi.env", `# Kiwi\nKIWI_ORIGIN=${ORIGIN}\nKIWI_DATA_DIR=/var/lib/kiwi\n`);
    const state = world(io);
    state.served = () => {
      const key = io.files.get("/var/lib/kiwi/connect-key.jwk");
      const vars = parseEnvFile(io.files.get("/work/kiwi.env") ?? "");
      return key === undefined || vars.KIWI_FORGE !== "connect"
        ? null
        : { key: JSON.parse(key) as JWK, installation: Number(vars.KIWI_INSTALLATION_ID) };
    };
    const code = await cli(io, [
      "connect",
      "--env-file",
      "kiwi.env",
      "--installation",
      "202",
      "--repository",
      "acme/site",
      "--connect-url",
      CONNECT,
    ]);
    expect(code).toBe(0);
    expect(io.privateFiles).toContain("/var/lib/kiwi/connect-key.jwk");
    expect(io.privateFiles).toContain("/work/kiwi.env");
    const vars = parseEnvFile(io.files.get("/work/kiwi.env") ?? "");
    expect(vars).toMatchObject({
      KIWI_FORGE: "connect",
      KIWI_INSTALLATION_ID: "202",
      KIWI_REPOSITORY: "acme/site",
      KIWI_CONNECT_URL: CONNECT,
    });
    expect(io.files.get("/work/kiwi.env")).toMatch(/^# Kiwi\n/);
    expect(io.errors).toContain("Restart Kiwi");
    expect(io.runs).toEqual([]);
  });

  it("asks which installation when several are administered, and stops when the key never shows", async () => {
    const io = new FakeIo();
    io.interactive = true;
    io.answers.push("9", "1");
    io.files.set("/work/wrangler.jsonc", CONFIG);
    world(io);
    const code = await cli(io, ["connect", "--repository", "acme/knowledge", "--timeout", "30"]);
    // Installation 101 (alice's own) covers no repository named acme/knowledge.
    expect(code).toBe(2);
    expect(io.errors).toContain("1. alice (user, installation 101)");
    expect(io.errors).toContain("2. acme (organization, installation 202)");
    expect(io.errors).not.toContain("other");
  });

  it("gives up when the deployment does not serve the new key in time", async () => {
    const io = new FakeIo();
    io.files.set("/work/wrangler.jsonc", CONFIG);
    world(io);
    const code = await cli(io, ["connect", "--installation", "202", "--timeout", "60"]);
    expect(code).toBe(1);
    expect(io.errors).toContain("did not answer with the new key in time");
    expect(io.requests.some((request) => request.url === `${CONNECT}/register`)).toBe(false);
  });

  it("refuses the template's placeholder origin and an installation the person does not administer", async () => {
    const io = new FakeIo();
    io.files.set("/work/wrangler.jsonc", CONFIG.replace(ORIGIN, "https://kiwi.example.com"));
    expect(await cli(io, ["connect"])).toBe(2);
    expect(io.errors).toContain("--origin");

    const other = new FakeIo();
    other.files.set("/work/wrangler.jsonc", CONFIG);
    world(other);
    expect(await cli(other, ["connect", "--installation", "303"])).toBe(2);
    expect(other.errors).toContain("installation 303 is not one you administer");
  });
});
