import { ESLint } from "eslint";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../../", import.meta.url));

async function lint(code: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: root });
  const [result] = await eslint.lintText(code, { filePath: "host/packages/ports/src/probe.ts" });
  return (result?.messages ?? [])
    .filter((m) => m.ruleId === "kiwi/no-module-state")
    .map((m) => m.message);
}

describe("module-scope state rule", () => {
  it("refuses mutable module-scope state in host sources", async () => {
    for (const code of [
      "let counter = 0;\nexport const read = (): number => counter;\n",
      "export let shared = 1;\n",
      "const cache = new Map<string, number>();\nexport const get = (k: string): number | undefined => cache.get(k);\n",
      "export const seen: string[] = [];\n",
      "export const config = { retries: 3 };\n",
      "export const list = [1, 2] as const;\n",
      "const makeCache = (): Map<string, number> => new Map();\nexport const cache = makeCache();\n",
      "export const registry = (() => new Set<string>())();\n",
      "export const bag = Object.create(null);\n",
      "export class Counter {\n  static count = 0;\n}\n",
      "export class Cache {\n  static readonly entries = new Map<string, number>();\n}\n",
      "export class Boot {\n  static {\n    Boot.name.toString();\n  }\n}\n",
      "export default { fetch: (): number => 1 };\n",
      "export const table = Object.freeze({ inner: { mutable: true } });\n",
      "export const rows = Object.freeze([[1, 2]]);\n",
      "export const encoder = new TextEncoder();\n",
      "export const bytes = Uint8Array.from([1, 2]);\n",
      "const z = { object: (): Map<string, number> => new Map() };\nexport const fake = z.object();\n",
      "const make = (): Map<string, number> => new Map();\nexport const made = make();\n",
    ]) {
      expect(await lint(code), code).not.toEqual([]);
    }
  });

  it("allows frozen constants, functions and classes", async () => {
    const code = [
      "export const LIMIT = 10;",
      "export const TABLE = Object.freeze([1, 2, 3]);",
      "export const NAME = `kiwi-${LIMIT}`;",
      "export function make(): Map<string, number> {\n  const local = new Map<string, number>();\n  return local;\n}",
      "export class Holder {\n  readonly items: number[] = [];\n  static readonly LIMIT = 3;\n}",
      "export const FROZEN = Object.freeze({ a: 1 });",
      "export const DEEP = Object.freeze({ a: Object.freeze([1, 2]), b: Object.freeze({ c: 'x' }) });",
      "export const MORE = Object.freeze({ ...FROZEN, d: 2 });",
      "export const SUM = LIMIT * 2 + NAME.length;",
      "export default Object.freeze({ fetch: (): number => 1 });",
      "",
    ].join("\n");
    expect(await lint(code)).toEqual([]);
  });

  it("treats zod schemas, and local arrows returning them, as immutable", async () => {
    const code = [
      'import { z } from "zod";',
      "const token = (min: number) => z.string().min(min);",
      "export const id = z.object({ id: z.number().int() }).strict();",
      "export const state = token(16);",
      "",
    ].join("\n");
    expect(await lint(code)).toEqual([]);
  });

  it("allows the isolate's ImmutableCache from @kiwi/ports, and nothing like it", async () => {
    expect(
      await lint(
        [
          'import { ImmutableCache } from "@kiwi/ports";',
          "export const cache = new ImmutableCache();",
          "export const bounded = new ImmutableCache({ maxBytes: 1024 * 1024 });",
          "",
        ].join("\n"),
      ),
    ).toEqual([]);
    for (const code of [
      // Not imported from the ports: another class of the same name.
      "class ImmutableCache {}\nexport const cache = new ImmutableCache();\n",
      'import { ImmutableCache } from "./elsewhere.js";\nexport const cache = new ImmutableCache();\n',
      // Renamed on import, or given arguments that are not immutable.
      'import { ImmutableCache as Cache } from "@kiwi/ports";\nexport const cache = new Cache();\n',
      'import { ImmutableCache } from "@kiwi/ports";\nconst size = (): number => Date.now();\nexport const cache = new ImmutableCache({ maxBytes: size() });\n',
      'import type { ImmutableCache } from "@kiwi/ports";\nexport const cache = new ImmutableCache();\n',
    ]) {
      expect(await lint(code), code).not.toEqual([]);
    }
  });
});
