import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
/** The repository's diagrams, which the site serves under /diagrams. */
const DIAGRAMS = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "assets",
  "diagrams",
);
const read = (name: string): string => readFileSync(join(PUBLIC, name), "utf8");

/** Every page, as its path under public/: the English ones at the root, the Vietnamese in vi/. */
const PAGES = [
  ...readdirSync(PUBLIC).filter((name) => name.endsWith(".html")),
  ...readdirSync(join(PUBLIC, "vi"))
    .filter((name) => name.endsWith(".html"))
    .map((name) => `vi/${name}`),
];
/** The pages a search engine indexes, each with its counterpart in the other language. */
const TWINS: readonly (readonly [en: string, vi: string])[] = [
  ["index.html", "vi/index.html"],
  ["privacy.html", "vi/privacy.html"],
];
const ORIGIN = "https://kiwi.cooly.me";

const langOf = (page: string): string => (page.startsWith("vi/") ? "vi" : "en");

/** The file a site path is served from (`/` and `/vi/` are directory indexes). */
function fileOf(path: string): string {
  const bare = path.replace(/^\//, "");
  if (bare === "" || bare.endsWith("/")) return `${bare}index.html`;
  return existsSync(join(PUBLIC, `${bare}.html`)) ? `${bare}.html` : bare;
}

/** The URL a page is served at. */
function urlOf(page: string): string {
  return `${ORIGIN}/${page.replace(/index\.html$/, "").replace(/\.html$/, "")}`;
}

/** The text an attribute or a text node holds, with the entities these pages use decoded. */
function text(html: string): string {
  return html
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** The bodies of a page's inline scripts. */
function inlineScripts(html: string): string[] {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");
}

/** The light and the dark value of every `--token: light-dark(#light, #dark)` in site.css. */
function schemes(): { light: Map<string, string>; dark: Map<string, string> } {
  const root = /:root\s*{([^}]*)}/.exec(read("site.css"))?.[1];
  if (root === undefined) throw new Error("site.css lacks its :root");
  const light = new Map<string, string>();
  const dark = new Map<string, string>();
  for (const match of root.matchAll(
    /--([a-z-]+):\s*light-dark\(\s*(#[0-9a-f]{6})\s*,\s*(#[0-9a-f]{6})\s*\)\s*;/gi,
  )) {
    const [, name, day, night] = match;
    if (name === undefined || day === undefined || night === undefined) continue;
    light.set(name, day.toLowerCase());
    dark.set(name, night.toLowerCase());
  }
  return { light, dark };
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
  ["fg", "surface"],
  ["muted", "bg"],
  ["muted", "surface"],
  ["link", "bg"],
  ["primary-ink", "primary"],
  ["primary-ink", "primary-hover"],
  ["code-fg", "code-bg"],
  ["code-fg", "code-line"],
  ["code-muted", "code-bg"],
  ["code-key", "code-bg"],
  ["code-ok", "code-bg"],
];

/** Marks and boundaries that carry meaning: 3:1. */
const MARKS: readonly (readonly [string, string])[] = [
  ["focus", "bg"],
  ["line-strong", "bg"],
  ["line-strong", "surface"],
  ["primary", "bg"],
  ["pulse", "bg"],
  ["no", "surface"],
  ["yes", "bg"],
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

  it("names colours only through the tokens, each a light and a dark value", () => {
    const css = read("site.css");
    const root = /:root\s*{([^}]*)}/.exec(css)?.[1] ?? "";
    const colours = [...root.matchAll(/--[a-z-]+:\s*(?:#|light-dark)/g)].length;
    expect(colours).toBe(schemes().light.size);
    const outsideRoot = css.replace(/:root\s*{[^}]*}/, "");
    expect(outsideRoot.match(/#[0-9a-f]{3,8}\b/gi) ?? []).toEqual([]);
  });

  it("follows the device unless the reader picked a theme", () => {
    const css = read("site.css");
    expect(css).toMatch(/:root\s*{\s*color-scheme:\s*light dark;/);
    expect(css).toMatch(/:root\[data-theme="light"\]\s*{\s*color-scheme:\s*light;/);
    expect(css).toMatch(/:root\[data-theme="dark"\]\s*{\s*color-scheme:\s*dark;/);
  });
});

describe("layout", () => {
  it("sets no fixed width a 320 px screen could not hold", () => {
    // A diagram keeps its own width inside a frame that scrolls sideways (.pan), so its text
    // stays readable on a phone.
    const css = read("site.css").replace(/\.pan img\s*{[^}]*}/, "");
    for (const match of css.matchAll(/(?:^|[\s;{])(?:min-)?width:\s*(\d+)px/g)) {
      expect(Number(match[1]), match[0]).toBeLessThanOrEqual(288);
    }
  });

  it("wraps every block of code inside its own width", () => {
    const term = /\.term pre\s*{([^}]*)}/.exec(read("site.css"))?.[1] ?? "";
    expect(term).toContain("white-space: pre-wrap");
    expect(term).toContain("overflow-wrap: anywhere");
    for (const page of PAGES) {
      const html = read(page);
      const blocks = html.match(/<pre[\s>]/g)?.length ?? 0;
      const inTerm = [...html.matchAll(/class="term"[\s\S]*?<pre[\s>]/g)].length;
      expect(inTerm, page).toBe(blocks);
    }
  });

  it("scrolls a diagram inside its frame, which a keyboard can reach", () => {
    const pan = /\.pan\s*{([^}]*)}/.exec(read("site.css"))?.[1] ?? "";
    expect(pan).toContain("overflow-x: auto");
    for (const page of PAGES) {
      for (const frame of read(page).matchAll(/<div class="pan"[^>]*>/g)) {
        expect(frame[0], page).toMatch(/tabindex="0"/);
        expect(frame[0], page).toMatch(/aria-label="[^"]+"/);
      }
    }
  });

  it("stops the moving dots for a reader who asks for less motion", () => {
    const reduced = /@media \(prefers-reduced-motion: reduce\)\s*{([\s\S]*)}\s*$/.exec(
      read("site.css"),
    )?.[1];
    expect(reduced).toMatch(/\.pulses path\s*{[^}]*animation: none/);
  });

  it("loads the font's latin and vietnamese faces from this site", () => {
    const fonts = [...read("site.css").matchAll(/url\("\/(fonts\/[^"]+)"\)/g)].map(
      (m) => m[1] ?? "",
    );
    expect(fonts).toEqual([
      "fonts/bevietnampro-latin.woff2",
      "fonts/bevietnampro-vietnamese.woff2",
    ]);
    for (const font of fonts) expect(existsSync(join(PUBLIC, font)), font).toBe(true);
  });
});

describe("pages", () => {
  it("has an English and a Vietnamese page of each kind", () => {
    for (const page of PAGES.filter((name) => !name.startsWith("vi/"))) {
      expect(PAGES, page).toContain(`vi/${page}`);
    }
  });

  it.each(PAGES)("%s is a complete document in its language", (page) => {
    const html = read(page);
    expect(html).toMatch(/^<!doctype html>/i);
    expect(html).toContain(`<html lang="${langOf(page)}">`);
    expect(html).toMatch(/<meta name="viewport" content="width=device-width, initial-scale=1"/);
    expect(html).toMatch(/<title>[^<]+<\/title>/);
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toMatch(/<main id="main"/);
    expect(html).toMatch(/<a class="skip" href="#main">/);
  });

  it.each(PAGES)("%s has the theme button and a switch to the other language", (page) => {
    const html = read(page);
    expect(html).toMatch(
      /<button\s+class="theme"\s+type="button"\s+aria-label="[^"]+"\s+data-system="[^"]+"\s+data-light="[^"]+"\s+data-dark="[^"]+"/,
    );
    const other = langOf(page) === "en" ? "vi" : "en";
    const lang = new RegExp(`<a class="lang" href="([^"]+)" hreflang="${other}" lang="${other}">`);
    const target = lang.exec(html)?.[1];
    expect(target, page).toBeDefined();
    expect(langOf(fileOf(target ?? ""))).toBe(other);
  });

  it.each(TWINS)("%s and %s name each other", (en, vi) => {
    for (const [page, twin] of [
      [en, vi],
      [vi, en],
    ] as const) {
      const html = read(page);
      expect(html).toContain(`<link rel="canonical" href="${urlOf(page)}" />`);
      expect(html).toContain(
        `<link rel="alternate" hreflang="${langOf(page)}" href="${urlOf(page)}" />`,
      );
      expect(html).toContain(
        `<link rel="alternate" hreflang="${langOf(twin)}" href="${urlOf(twin)}" />`,
      );
      expect(html).toContain(`<link rel="alternate" hreflang="x-default" href="${urlOf(en)}" />`);
      const lang = /<a class="lang" href="([^"]+)"/.exec(html)?.[1] ?? "";
      expect(fileOf(lang)).toBe(twin);
    }
  });

  it.each(TWINS)("%s and %s have the same parts and links", (en, vi) => {
    const shape = (html: string): string[] =>
      [...html.matchAll(/<(h1|h2|section|pre|button|li|dt)\b/g)].map((m) => m[1] ?? "");
    expect(shape(read(vi))).toEqual(shape(read(en)));
    const outbound = (html: string): string[] =>
      [...html.matchAll(/href="(https:\/\/(?!kiwi\.cooly\.me)[^"]+)"/g)].map((m) => m[1] ?? "");
    expect(outbound(read(vi))).toEqual(outbound(read(en)));
  });

  it.each(PAGES)("%s links only to files that exist", (page) => {
    for (const match of read(page).matchAll(/(?:href|src)="(\/[^"#?]*)/g)) {
      const path = match[1] ?? "";
      expect(existsSync(join(PUBLIC, fileOf(path))), `${page}: ${path}`).toBe(true);
    }
  });

  it.each(PAGES)("%s loads nothing from another origin and runs one known script", (page) => {
    const html = read(page);
    const loaded = [...html.matchAll(/<(?:script|img|link)\b[^>]*>/g)]
      .map((tag) => tag[0])
      .filter((tag) => !/rel="(?:canonical|alternate)"/.test(tag))
      .flatMap((tag) => [...tag.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1] ?? ""));
    expect(loaded.filter((url) => !url.startsWith("/"))).toEqual([]);
    expect(html).not.toMatch(/\sstyle="/);
    expect(html).not.toMatch(/\son[a-z]+="/);
    expect(inlineScripts(html)).toHaveLength(1);
    expect(html).toMatch(/<script src="\/site\.js" defer><\/script>/);
  });

  it.each(PAGES)("%s sizes every image and describes the ones that carry meaning", (page) => {
    for (const tag of read(page).match(/<img\b[^>]*>/g) ?? []) {
      expect(tag, page).toMatch(/\swidth="\d+"/);
      expect(tag, page).toMatch(/\sheight="\d+"/);
      expect(tag, page).toMatch(/\salt="[^"]*"/);
      if (tag.includes("/diagrams/")) {
        expect(tag, page).toMatch(/\salt="[^"]{40,}"/);
        expect(tag, page).toContain('loading="lazy"');
      }
    }
  });

  it.each(PAGES)("%s shows each diagram in the light and the dark theme", (page) => {
    const shown = [
      ...read(page).matchAll(
        /class="on-(light|dark)"\s+src="\/diagrams\/([a-z]+)-(light|dark)\.svg"/g,
      ),
    ];
    for (const [, theme, , file] of shown) expect(file).toBe(theme);
    const names = (theme: string): string[] =>
      shown.filter((m) => m[1] === theme).map((m) => m[2] ?? "");
    expect(names("dark")).toEqual(names("light"));
  });

  it("serves the repository's diagrams unchanged, one file for each theme", () => {
    const served = readdirSync(join(PUBLIC, "diagrams")).sort();
    expect(served).toEqual(readdirSync(DIAGRAMS).sort());
    for (const file of served) {
      expect(readFileSync(join(PUBLIC, "diagrams", file)), file).toEqual(
        readFileSync(join(DIAGRAMS, file)),
      );
    }
  });

  it.each(PAGES)("%s copies exactly the command it shows", (page) => {
    const html = read(page);
    const copies = [...html.matchAll(/data-copy=(?:"([^"]+)"|'([^']+)')/g)].map((m) =>
      text(m[1] ?? m[2] ?? ""),
    );
    const shown = [...html.matchAll(/<pre><span class="p">\$ <\/span>([^<]+)<\/pre>/g)].map((m) =>
      text(m[1] ?? ""),
    );
    expect(copies).toEqual(shown);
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

  it("the sitemap lists every indexed page", () => {
    const listed = [...read("sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(listed).toEqual(TWINS.flat().map(urlOf));
  });
});

describe("headers", () => {
  const policy = /Content-Security-Policy: (.+)/.exec(read("_headers"))?.[1] ?? "";

  it("allow only the site's own files", () => {
    expect(policy).toContain("default-src 'none'");
    expect(policy).toMatch(/script-src 'self'( 'sha256-[A-Za-z0-9+/=]+')*;/);
    expect(policy).toContain("style-src 'self';");
    expect(policy).not.toMatch(/unsafe|https?:/);
  });

  it("allow each page's theme bootstrap by its hash, and nothing else inline", () => {
    const hashes = new Set(
      PAGES.flatMap((page) => inlineScripts(read(page))).map(
        (body) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`,
      ),
    );
    expect(hashes.size).toBe(1);
    expect([...policy.matchAll(/'sha256-[^']+'/g)].map((m) => m[0])).toEqual([...hashes]);
  });
});
