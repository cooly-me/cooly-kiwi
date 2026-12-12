import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import { SERVER_VERSION } from "../src/mcp/server.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { NoopTelemetry } from "@kiwi/ports";
import { ManualClock } from "@kiwi/ports/testing";
import { FakeEngine } from "@kiwi/engine/testing";
import {
  ConfigError,
  LIFETIMES,
  adminRedirectRefused,
  isLoopbackRedirect,
  OidcSignIn,
  SettingsError,
  SignInFailed,
  eventMatches,
  GovernanceSecrets,
  listedClient,
  grantedScopes,
  personOf,
  readConfig,
  readLabels,
  readSettings,
  recordCorpora,
  ServerTimings,
  TimingTelemetry,
  scopesSupported,
  signWebhook,
  stdioCaller,
  within,
} from "../src/index.js";
import { SUITE_FILES } from "../src/testing/index.js";
import { LIMITS, searchSchema } from "../src/mcp/schemas.js";
import { repositoryChanges } from "../src/builds/proposals.js";
import { matchedNothing } from "../src/gaps.js";
import { ToolRefusal } from "../src/mcp/calls.js";

const governance = new FakeEngine().governance({
  ".kiwi/kiwi.toml": SUITE_FILES[".kiwi/kiwi.toml"],
  ".kiwi/principals.yaml": SUITE_FILES[".kiwi/principals.yaml"],
  KIWIOWNERS: SUITE_FILES.KIWIOWNERS,
});

describe("configuration", () => {
  it("serves a local repository by its absolute path, with no forge", () => {
    const local = readConfig({ KIWI_ORIGIN: "http://localhost:8787", KIWI_SOURCE: "/srv/kb" });
    expect(local.source).toBe("/srv/kb");
    expect(local.forge).toEqual({ kind: "none" });
    expect(
      readConfig({
        KIWI_ORIGIN: "http://localhost:8787",
        KIWI_SOURCE: "/srv/kb",
        KIWI_FORGE: "none",
      }).forge,
    ).toEqual({ kind: "none" });
    expect(() => readConfig({ KIWI_ORIGIN: "http://localhost:8787", KIWI_SOURCE: "kb" })).toThrow(
      /absolute path/,
    );
    expect(() =>
      readConfig({
        KIWI_ORIGIN: "http://localhost:8787",
        KIWI_SOURCE: "/srv/kb",
        KIWI_FORGE: "connect",
        KIWI_CONNECT_URL: "https://connect.example",
        KIWI_INSTALLATION_ID: "7",
      }),
    ).toThrow(/KIWI_FORGE must be none/);
  });

  it("reads a deployment behind Kiwi Connect, and refuses what is incomplete", () => {
    expect(
      readConfig({
        KIWI_ORIGIN: "https://kiwi.example.com/",
        KIWI_CONNECT_URL: "https://connect.example",
        KIWI_INSTALLATION_ID: "7",
      }),
    ).toEqual({
      origin: "https://kiwi.example.com",
      corpus: "default",
      forge: { kind: "connect", connectUrl: "https://connect.example", installationId: 7 },
      repository: null,
      branch: "main",
      shards: 1,
      serverTiming: false,
      source: null,
    });
    expect(
      readConfig({
        KIWI_ORIGIN: "http://localhost:8787",
        KIWI_FORGE: "none",
        KIWI_REPOSITORY: "acme/knowledge",
        KIWI_BRANCH: "release",
      }),
    ).toMatchObject({ repository: "acme/knowledge", branch: "release" });
    expect(
      readConfig({ KIWI_ORIGIN: "http://localhost:8787", KIWI_FORGE: "none", KIWI_SHARDS: "4" })
        .shards,
    ).toBe(4);
    expect(() =>
      readConfig({ KIWI_ORIGIN: "http://localhost:8787", KIWI_FORGE: "none", KIWI_SHARDS: "0" }),
    ).toThrow();
    expect(() =>
      readConfig({
        KIWI_ORIGIN: "http://localhost:8787",
        KIWI_FORGE: "none",
        KIWI_REPOSITORY: "x",
      }),
    ).toThrow(ConfigError);
    expect(readConfig({ KIWI_ORIGIN: "http://localhost:8787", KIWI_FORGE: "none" }).origin).toBe(
      "http://localhost:8787",
    );
    expect(() =>
      readConfig({ KIWI_ORIGIN: "http://kiwi.example.com", KIWI_FORGE: "none" }),
    ).toThrow(ConfigError);
    expect(() => readConfig({ KIWI_ORIGIN: "https://kiwi.example.com" })).toThrow(
      /KIWI_CONNECT_URL/,
    );
  });

  it("reads the server's tables of kiwi.toml and refuses unknown keys", () => {
    const settings = readSettings(SUITE_FILES[".kiwi/kiwi.toml"]);
    expect(settings.signin.provider).toBe("github");
    expect(settings.telemetry).toMatchObject({
      archive: true,
      recordRequests: false,
      webhooks: [{ name: "siem", secret: "KIWI_USER_SIEM", batch: 10 }],
    });
    expect(() => readSettings("[telemetry]\nphone_home = true\n")).toThrow(SettingsError);
    expect(() => readSettings('[signin]\nprovider = "oidc"\n')).toThrow(SettingsError);
    // Governance names only secrets of its own prefix, never the deployment's keys.
    for (const name of ["KIWI_CONNECT_KEY", "KIWI_GITHUB_APP_KEY", "AWS_SECRET_ACCESS_KEY"]) {
      expect(() =>
        readSettings(`[telemetry.webhooks.x]\nurl = "https://x.example"\nsecret = "${name}"\n`),
      ).toThrow(SettingsError);
    }
    expect(() =>
      readSettings('[telemetry.webhooks.x]\nurl = "http://insecure.example"\nsecret = "S"\n'),
    ).toThrow(SettingsError);
    expect(eventMatches(["kiwi.build.*"], "kiwi.build.published")).toBe(true);
    expect(eventMatches(["kiwi.build.*"], "kiwi.audit")).toBe(false);
  });
});

describe("the server's kiwi.toml tables", () => {
  it("agree with the engine's check on every shared case", () => {
    const file = readFileSync(
      fileURLToPath(new URL("../../../../fixtures/kiwi-toml/server-tables.toml", import.meta.url)),
      "utf8",
    );
    const { case: cases } = parseToml(file) as {
      case: { name: string; valid: boolean; toml: string }[];
    };
    expect(cases.length).toBeGreaterThan(20);
    for (const entry of cases) {
      let valid = true;
      try {
        recordCorpora(readSettings(entry.toml).records, "default");
      } catch (error) {
        expect(error).toBeInstanceOf(SettingsError);
        valid = false;
      }
      expect({ name: entry.name, valid }).toEqual({ name: entry.name, valid: entry.valid });
    }
  });

  it("default a sign-in to thirty days and an agent's token to ninety", () => {
    expect(readSettings("")).toMatchObject({
      signin: { grantDays: LIFETIMES.grantDays },
      tokens: { agentMaxDays: LIFETIMES.agentTokenDays },
    });
    expect([LIFETIMES.grantDays, LIFETIMES.agentTokenDays]).toEqual([30, 90]);
    expect(readSettings("[signin]\ngrant_days = 7\n[tokens]\nagent_max_days = 14\n")).toMatchObject(
      { signin: { grantDays: 7 }, tokens: { agentMaxDays: 14 } },
    );
  });
});

describe("tool arguments", () => {
  it("limits a query and a literal to the engine's characters, counted as code points", () => {
    const at = "q".repeat(LIMITS.maxQueryChars);
    expect(searchSchema.safeParse({ queries: [at] }).success).toBe(true);
    expect(searchSchema.safeParse({ queries: [`${at}q`] }).success).toBe(false);
    expect(searchSchema.safeParse({ literal: `${at}q` }).success).toBe(false);
    // An astral character is two UTF-16 units and one character, as the engine counts it.
    expect(searchSchema.safeParse({ literal: "😀".repeat(LIMITS.maxQueryChars) }).success).toBe(
      true,
    );
  });
});

describe("knowledge gaps", () => {
  it("count a search whose words matched nothing, dense neighbours or not", () => {
    expect(matchedNothing({ results: [] })).toBe(true);
    expect(matchedNothing({ results: [{ id: "a", why: ["vec", "graph"] }] })).toBe(true);
    expect(
      matchedNothing({
        results: [
          { id: "a", why: ["vec"] },
          { id: "b", why: ["bm25"] },
        ],
      }),
    ).toBe(false);
    expect(matchedNothing({ matches: [] })).toBe(false);
  });
});

describe("proposals", () => {
  it("take sections as the repository names them, and never a record's", () => {
    const changes = [
      { section: "acme:guide/a#b", content: "x" },
      { section: "guide/c", content: "y" },
      { path: "guide/d.md" },
    ];
    expect(repositoryChanges(changes, "acme", ["tickets"])).toEqual([
      { section: "guide/a#b", content: "x" },
      { section: "guide/c", content: "y" },
      { path: "guide/d.md" },
    ]);
    expect(() =>
      repositoryChanges([{ section: "tickets:tickets/1", content: "z" }], "acme", ["tickets"]),
    ).toThrow(ToolRefusal);
  });
});

describe("scopes", () => {
  it("advertise the real labels and narrow reading", () => {
    expect(scopesSupported(["finance", "bad label"])).toEqual([
      "kiwi:read",
      "kiwi:propose",
      "kiwi:admin",
      "kiwi:label:finance",
    ]);
    expect(readLabels(["kiwi:read", "kiwi:label:public"])).toBeNull();
    expect(readLabels(["kiwi:label:public"])).toEqual(["public"]);
    expect(readLabels(["kiwi:propose"])).toEqual([]);
  });

  it("never hand on more than the holder has", () => {
    expect(within("kiwi:label:finance", ["kiwi:read"], false)).toBe(true);
    expect(within("kiwi:label:finance", ["kiwi:label:public"], false)).toBe(false);
    expect(within("kiwi:admin", ["kiwi:read", "kiwi:admin"], false)).toBe(false);
    expect(within("kiwi:ingest:records", ["kiwi:admin"], true)).toBe(true);
    expect(within("kiwi:client:cli", ["kiwi:read"], true)).toBe(false);
    expect(grantedScopes(["kiwi:admin", "kiwi:read"], scopesSupported([]), false)).toEqual([
      "kiwi:read",
    ]);
    expect(grantedScopes(["openid"], scopesSupported([]), true)).toEqual(["kiwi:read"]);
  });
});

describe("principals and clients", () => {
  const directory = governance.directory;

  it("match people by GitHub id or verified e-mail, with sso only", () => {
    expect(personOf(directory, { provider: "github", subject: "1001", email: null })?.id).toBe(
      "alice",
    );
    expect(
      personOf(directory, { provider: "oidc", subject: "x", email: "bob@acme.test" })?.id,
    ).toBe("bob");
    expect(personOf(directory, { provider: "github", subject: "1003", email: null })).toBeNull();
    expect(personOf(directory, { provider: "oidc", subject: "x", email: null })).toBeNull();
    expect(
      personOf(directory, { provider: "github", subject: "9", email: "dave@acme.test" }),
    ).toBeNull();
    expect(
      personOf(directory, { provider: "github", subject: "9", email: "bob@acme.test" })?.id,
    ).toBe("bob");
  });

  it("list the only clients that authorize; admin only through an admin client", () => {
    expect(listedClient(directory, "https://client.example/kiwi.json")?.admin).toBe(true);
    expect(listedClient(directory, "https://narrow.example/kiwi.json")?.admin).toBe(false);
    expect(listedClient(directory, "https://elsewhere.example/c.json")).toBeNull();
    expect(listedClient(directory, "aRandomClientId")).toBeNull();
    expect(stdioCaller(directory, "alice", "cli")).toMatchObject({
      admin: false,
      client: "(unidentified)",
    });
    expect(stdioCaller(directory, "alice", "https://client.example/kiwi.json").admin).toBe(true);
    expect(() => stdioCaller(directory, "nobody", "cli")).toThrow(/unknown_principal/);
  });
});

describe("admin redirects", () => {
  it("send kiwi:admin to loopback redirects only", () => {
    for (const uri of [
      "http://127.0.0.1:5555/callback",
      "http://localhost/callback",
      "http://[::1]:80/cb",
    ]) {
      expect(isLoopbackRedirect(uri), uri).toBe(true);
    }
    for (const uri of [
      "https://127.0.0.1/callback",
      "http://127.0.0.1.evil.example/cb",
      "https://claude.ai/callback",
      "not a url",
    ]) {
      expect(isLoopbackRedirect(uri), uri).toBe(false);
    }
    const admin = { id: "https://kiwi.cooly.me/cli/client.json", admin: true, labels: null };
    expect(adminRedirectRefused(admin, ["kiwi:admin"], "https://evil.example/cb")).toBe(true);
    expect(adminRedirectRefused(admin, ["kiwi:read"], "https://evil.example/cb")).toBe(false);
    expect(adminRedirectRefused(admin, ["kiwi:admin"], "http://127.0.0.1:1/cb")).toBe(false);
    expect(
      adminRedirectRefused({ ...admin, admin: false }, ["kiwi:admin"], "https://e.example/cb"),
    ).toBe(false);
  });
});

describe("governance secrets", () => {
  it("reads only names with the governance prefix", async () => {
    const secrets = new GovernanceSecrets({
      get: async (name) => `value of ${name}`,
      require: async (name) => `value of ${name}`,
    });
    expect(await secrets.get("KIWI_USER_SIEM")).toBe("value of KIWI_USER_SIEM");
    await expect(secrets.get("KIWI_CONNECT_KEY")).rejects.toThrow(/may not name/);
    await expect(secrets.require("KIWI_GITHUB_APP_KEY")).rejects.toThrow(/may not name/);
  });
});

describe("Standard Webhooks", () => {
  it("signs as the specification's example does", async () => {
    expect(
      await signWebhook(
        "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
        "msg_p5jXN8AQM9LWM0D4loKWxJek",
        1614265330,
        '{"test": 2432232314}',
      ),
    ).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });
});

describe("OIDC sign-in", () => {
  async function provider(options: { verified: boolean; nonce?: string }) {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
    const issuer = "https://idp.example";
    let nonce = "";
    const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
        });
      }
      if (url.pathname === "/jwks") {
        return Response.json({ keys: [jwk] });
      }
      const body = new URLSearchParams(String(init?.body));
      expect(body.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const idToken = await new SignJWT({
        email: "Bob@Acme.test",
        email_verified: options.verified,
        nonce: options.nonce ?? nonce,
      })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(issuer)
        .setAudience("kiwi-client")
        .setSubject("oidc-bob")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
      return Response.json({ id_token: idToken });
    };
    const signIn = new OidcSignIn(
      { issuer, clientId: "kiwi-client", clientSecret: null, scopes: ["openid", "email"] },
      null,
      fetch,
      new ManualClock(Date.now()),
    );
    const secrets = {
      state: "s".repeat(43),
      verifier: "v".repeat(43),
      redirectUri: "https://kiwi.example.com/oauth/callback",
    };
    const url = new URL(await signIn.begin(secrets));
    nonce = url.searchParams.get("nonce") ?? "";
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    return { signIn, secrets };
  }

  it("verifies the ID token and its nonce, and vouches only for a verified e-mail", async () => {
    const ok = await provider({ verified: true });
    const callback = `https://kiwi.example.com/oauth/callback?state=${ok.secrets.state}&code=c`;
    expect(await ok.signIn.complete(callback, ok.secrets)).toEqual({
      provider: "oidc",
      subject: "oidc-bob",
      email: "bob@acme.test",
    });
    const unverified = await provider({ verified: false });
    expect((await unverified.signIn.complete(callback, unverified.secrets)).email).toBeNull();
    const replayed = await provider({ verified: true, nonce: "another" });
    await expect(replayed.signIn.complete(callback, replayed.secrets)).rejects.toThrow(
      SignInFailed,
    );
    await expect(
      ok.signIn.complete("https://kiwi.example.com/oauth/callback?state=forged&code=c", ok.secrets),
    ).rejects.toThrow(SignInFailed);
  });
});

describe("server timing", () => {
  it("sums each phase, counts repeats, and names notes without durations", async () => {
    let now = 1_000;
    const timings = new ServerTimings({ now: () => now }, async () => {});
    const telemetry = new TimingTelemetry(new NoopTelemetry(), timings);
    await telemetry.span("kiwi.session", {}, async () => {
      now += 120;
    });
    for (const ms of [10, 15]) {
      await telemetry.span("kiwi.tool kiwi_search", {}, (span) =>
        span.span("kiwi.call.shard.query", {}, async () => {
          now += ms;
        }),
      );
    }
    timings.note("kiwi.cache", 'hits 1 misses "2"');
    expect(timings.header()).toBe(
      'kiwi.session;dur=120, kiwi.call.shard.query;dur=25;desc="x2", ' +
        'kiwi.tool-kiwi_search;dur=25;desc="x2", kiwi.cache;desc="hits 1 misses 2"',
    );
  });
});

describe("the MCP server's version", () => {
  it("is the package's version", () => {
    const pkg = JSON.parse(
      readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
    ) as { version: string };
    expect(SERVER_VERSION).toBe(pkg.version);
  });
});
