import { ESLint } from "eslint";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../../", import.meta.url));

async function lint(code: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: root });
  const [result] = await eslint.lintText(code, { filePath: "host/packages/ports/src/probe.ts" });
  return (result?.messages ?? [])
    .filter((m) => m.ruleId === "no-restricted-syntax")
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
      "",
    ].join("\n");
    expect(await lint(code)).toEqual([]);
  });
});
