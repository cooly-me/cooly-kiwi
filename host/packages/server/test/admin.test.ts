import { ConnectForgeCredentials, generateDeploymentKey } from "@kiwi/connect-client";
import { describe, expect, it } from "vitest";
import {
  CURSOR_SECRET,
  Runtime,
  SCOPES,
  adminTool,
  readConfig,
  type CallContext,
  type ServerDeps,
} from "../src/index.js";
import { ToolRefusal } from "../src/mcp/calls.js";

/** An admin's call context over stub ports: the secrets given, and the rotations made. */
function adminContext(secrets: Readonly<Record<string, string>>, rotations: string[]): CallContext {
  return {
    runtime: {
      deps: {
        clock: { now: () => 0 },
        secrets: { get: async (name: string) => secrets[name] ?? null },
      },
      coordinator: {
        rotateSecret: async (name: string) => {
          rotations.push(name);
        },
      },
      cursors: { forget: () => {} },
      emit: async () => {},
    },
    caller: { principal: { id: "alice" }, admin: true, scopes: [SCOPES.read, SCOPES.admin] },
    snapshot: null,
    oauth: null,
  } as unknown as CallContext;
}

describe("kiwi_admin rotate_cursor_key", () => {
  const scope = () => {
    throw new Error("no orchestrated call here");
  };

  it("rotates the generated key", async () => {
    const rotations: string[] = [];
    const outcome = await adminTool(
      adminContext({}, rotations),
      { action: "rotate_cursor_key" },
      scope,
    );
    expect(outcome.answer).toMatchObject({ rotated: true });
    expect(rotations).toEqual(["cursor"]);
  });

  it("refuses, rotating nothing, when the deployment sets its own cursor secret", async () => {
    const rotations: string[] = [];
    const refused = await adminTool(
      adminContext({ [CURSOR_SECRET]: "s".repeat(32) }, rotations),
      { action: "rotate_cursor_key" },
      scope,
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ToolRefusal);
    expect((refused as ToolRefusal).reason).toBe("cursor_secret_set");
    expect(rotations).toEqual([]);
  });
});

describe("the runtime's forge credentials", () => {
  it("are built again after a failed build, so a secret set later takes effect", async () => {
    const key = await generateDeploymentKey();
    const values = new Map<string, string>();
    const secrets = {
      get: async (name: string) => values.get(name) ?? null,
      require: async (name: string) => {
        const value = values.get(name);
        if (value === undefined) {
          throw new Error(`secret ${name} is not set`);
        }
        return value;
      },
    };
    const runtime = new Runtime({
      config: readConfig({
        KIWI_ORIGIN: "https://kiwi.acme.dev",
        KIWI_FORGE: "connect",
        KIWI_CONNECT_URL: "https://connect.kiwi.dev",
        KIWI_INSTALLATION_ID: "42",
      }),
      secrets,
      coordinator: { corpus: () => ({}) },
      components: { engine: {} },
      clock: { now: () => 0 },
      fetch: globalThis.fetch,
    } as unknown as ServerDeps);
    await expect(runtime.forge()).rejects.toThrow("KIWI_CONNECT_KEY is not set");
    values.set("KIWI_CONNECT_KEY", JSON.stringify(key.privateJwk));
    expect(await runtime.forge()).toBeInstanceOf(ConnectForgeCredentials);
    // Once built, the credentials are kept.
    values.delete("KIWI_CONNECT_KEY");
    expect(await runtime.forge()).toBeInstanceOf(ConnectForgeCredentials);
  });
});

describe("kiwi_admin issue_token on a coordinator that does not record issuers yet", () => {
  const DAY = 86_400_000;
  const scope = () => {
    throw new Error("no orchestrated call here");
  };

  /**
   * An older coordinator, as a deployment switching over may still run: it stores a token
   * without its issuer and answers it without the field.
   */
  function olderCoordinator(stored: Map<string, Record<string, unknown>>, revoked: string[]) {
    return {
      putToken: async (token: { id: string; owner: string; expiresAt: number }) => {
        stored.set(token.id, { id: token.id, owner: token.owner, expiresAt: token.expiresAt });
        return true;
      },
      listTokens: async (owner: string) =>
        [...stored.values()].filter((token) => token.owner === owner),
      revokeToken: async (id: string) => {
        revoked.push(id);
        return true;
      },
    };
  }

  it("bounds the token by the admin's own credential, as before issuers", async () => {
    const stored = new Map<string, Record<string, unknown>>();
    const revoked: string[] = [];
    let seed = 0;
    const context = {
      runtime: {
        deps: {
          clock: { now: () => 0 },
          random: {
            bytes: (n: number) => new Uint8Array(n).fill((seed += 1)),
          },
        },
        coordinator: olderCoordinator(stored, revoked),
        emit: async () => {},
      },
      caller: {
        principal: { id: "alice", kind: "person" },
        admin: true,
        scopes: [SCOPES.read, SCOPES.admin],
        clientId: "cli",
        credential: "grant:g1",
        issuableUntil: 29 * DAY,
      },
      snapshot: {
        governance: {
          directory: {
            principals: [{ id: "bot", kind: "agent", owner: "alice" }],
            clients: [{ id: "cli" }],
          },
        },
        settings: { tokens: { agentMaxDays: 90 } },
      },
      oauth: null,
    } as unknown as CallContext;
    const issue = (days: number) =>
      adminTool(
        context,
        { action: "issue_token", agent: "bot", scopes: [SCOPES.read], expires_in_days: days },
        scope,
      );
    // Past the admin's credential, the token it stored without an issuer is revoked, and the
    // call refused as it was before issuers were recorded.
    const refused = await issue(90).catch((error: unknown) => error);
    expect((refused as ToolRefusal).reason).toBe("expiry_too_long");
    expect(revoked).toEqual([...stored.keys()]);
    // Within it, the token stands.
    const outcome = await issue(20);
    const answer = outcome.answer as { id: string; expires_at: string };
    expect(Date.parse(answer.expires_at)).toBe(20 * DAY);
    expect(revoked).toHaveLength(1);
    expect(revoked).not.toContain(answer.id);
  });
});
