import { describe, expect, it } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { ManualClock } from "@kiwi/ports/testing";
import { FakeEngine } from "@kiwi/engine/testing";
import {
  ConfigError,
  OidcSignIn,
  SettingsError,
  SignInFailed,
  eventMatches,
  governedClient,
  grantedScopes,
  personOf,
  readConfig,
  readLabels,
  readSettings,
  scopesSupported,
  signWebhook,
  stdioCaller,
  within,
} from "../src/index.js";
import { SUITE_FILES } from "../src/testing/index.js";

const governance = new FakeEngine().governance({
  ".kiwi/kiwi.toml": SUITE_FILES[".kiwi/kiwi.toml"],
  ".kiwi/principals.yaml": SUITE_FILES[".kiwi/principals.yaml"],
  KIWIOWNERS: SUITE_FILES.KIWIOWNERS,
});

describe("configuration", () => {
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
    });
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
      webhooks: [{ name: "siem", secret: "SIEM_SECRET", batch: 10 }],
    });
    expect(() => readSettings("[telemetry]\nphone_home = true\n")).toThrow(SettingsError);
    expect(() => readSettings('[signin]\nprovider = "oidc"\n')).toThrow(SettingsError);
    expect(() =>
      readSettings('[telemetry.webhooks.x]\nurl = "http://insecure.example"\nsecret = "S"\n'),
    ).toThrow(SettingsError);
    expect(eventMatches(["kiwi.build.*"], "kiwi.build.published")).toBe(true);
    expect(eventMatches(["kiwi.build.*"], "kiwi.audit")).toBe(false);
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
  });

  it("govern listed clients and CIMD URLs as themselves, anything else as dynamic", () => {
    expect(governedClient(directory, "https://client.example/kiwi.json")).toBe(
      "https://client.example/kiwi.json",
    );
    expect(governedClient(directory, "https://elsewhere.example/c.json")).toBe(
      "https://elsewhere.example/c.json",
    );
    expect(governedClient(directory, "aRandomDcrId")).toBe("(dynamic)");
    expect(stdioCaller(directory, "alice", "cli")).toMatchObject({
      admin: true,
      client: "(unidentified)",
    });
    expect(() => stdioCaller(directory, "nobody", "cli")).toThrow(/unknown_principal/);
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
