import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
const PAGES = readdirSync(PUBLIC).filter((name) => name.endsWith(".html"));
const read = (name: string): string => readFileSync(join(PUBLIC, name), "utf8");

/** The custom properties of one `:root { … }` block. */
function tokens(block: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})\s*;/gi)) {
    const [, name, value] = match;
    if (name !== undefined && value !== undefined) found.set(name, value.toLowerCase());
  }
  return found;
}

/** The light tokens (the first `:root`) and the dark ones laid over them. */
function schemes(): { light: Map<string, string>; dark: Map<string, string> } {
  const css = read("site.css");
  const light = /:root\s*{([^}]*)}/.exec(css)?.[1];
  const dark = /prefers-color-scheme:\s*dark\)\s*{\s*:root\s*{([^}]*)}/.exec(css)?.[1];
  if (light === undefined || dark === undefined) throw new Error("site.css lacks a scheme");
  const lightTokens = tokens(light);
  return { light: lightTokens, dark: new Map([...lightTokens, ...tokens(dark)]) };
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r = 0, g = 0, b = 0] = channels.map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

/** Text over the ground it is set on: AA, 4.5:1. */
const TEXT: readonly (readonly [string, string])[] = [
  ["fg", "bg"],
  ["fg", "bg-subtle"],
  ["fg", "surface"],
  ["muted", "bg"],
  ["muted", "bg-subtle"],
  ["muted", "surface"],
  ["accent", "bg"],
  ["accent", "bg-subtle"],
  ["accent", "accent-subtle"],
  ["success", "success-subtle"],
  ["primary-ink", "primary"],
  ["primary-ink", "primary-hover"],
  ["brand-deep-fg", "brand-deep"],
  ["brand-deep-muted", "brand-deep"],
  ["code-fg", "code-bg"],
  ["code-muted", "code-bg"],
  ["code-accent", "code-bg"],
  ["code-success", "code-bg"],
];

/** Marks and boundaries that carry meaning: 3:1. */
const MARKS: readonly (readonly [string, string])[] = [
  ["focus", "bg"],
  ["focus", "bg-subtle"],
  ["line-strong", "bg"],
  ["primary", "bg"],
  ["primary", "bg-subtle"],
];

describe("colour", () => {
  for (const [scheme, table] of Object.entries(schemes())) {
    const pairs = [
      ...TEXT.map(([fg, bg]) => [fg, bg, 4.5] as const),
      ...MARKS.map(([fg, bg]) => [fg, bg, 3] as const),
    ];
    for (const [fg, bg, minimum] of pairs) {
      it(`${scheme}: ${fg} on ${bg} is at least ${minimum}:1`, () => {
        const a = table.get(fg);
        const b = table.get(bg);
        expect(a, `--${fg}`).toBeDefined();
        expect(b, `--${bg}`).toBeDefined();
        expect(contrast(a ?? "", b ?? "")).toBeGreaterThanOrEqual(minimum);
      });
    }
  }

  it("names colours only through the tokens", () => {
    const css = read("site.css");
    const outsideRoots = css.replace(/:root\s*{[^}]*}/g, "");
    expect(outsideRoots.match(/#[0-9a-f]{3,8}\b/gi) ?? []).toEqual([]);
  });
});

describe("pages", () => {
  it.each(PAGES)("%s is a complete document", (page) => {
    const html = read(page);
    expect(html).toMatch(/^<!doctype html>/i);
    expect(html).toMatch(/<html lang="en">/);
    expect(html).toMatch(/<meta name="viewport" content="width=device-width, initial-scale=1"/);
    expect(html).toMatch(/<title>[^<]+<\/title>/);
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toMatch(/<main id="main"/);
  });

  it.each(PAGES)("%s links only to files that exist", (page) => {
    const html = read(page);
    for (const match of html.matchAll(/(?:href|src)="(\/[^"#?]*)/g)) {
      const path = match[1] ?? "";
      const file =
        path === "/" ? "index.html" : path.endsWith("/") ? `${path}index.html` : path.slice(1);
      const exists = existsSync(join(PUBLIC, file)) || existsSync(join(PUBLIC, `${file}.html`));
      expect(exists, `${page}: ${path}`).toBe(true);
    }
  });

  it.each(PAGES)("%s loads nothing from another origin", (page) => {
    const html = read(page);
    const loaded = [...html.matchAll(/<(?:script|img|link)\b[^>]*>/g)]
      .map((tag) => tag[0])
      .filter((tag) => !/rel="canonical"/.test(tag))
      .flatMap((tag) => [...tag.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1] ?? ""));
    expect(loaded.filter((url) => !url.startsWith("/"))).toEqual([]);
    expect(html).not.toMatch(/\sstyle="/);
    expect(html).not.toMatch(/<script>(?!<\/script>)/);
  });

  it("every in-page anchor has its target", () => {
    for (const page of PAGES) {
      const html = read(page);
      const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
      for (const match of html.matchAll(/href="#([^"]+)"/g)) {
        expect(ids.has(match[1]), `${page}: #${match[1] ?? ""}`).toBe(true);
      }
    }
  });
});

describe("headers", () => {
  it("allow only the site's own files", () => {
    const policy = /Content-Security-Policy: (.+)/.exec(read("_headers"))?.[1] ?? "";
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("script-src 'self'");
    expect(policy).not.toMatch(/unsafe|https?:/);
  });
});
