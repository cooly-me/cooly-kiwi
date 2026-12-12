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
