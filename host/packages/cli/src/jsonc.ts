/**
 * The Worker's configuration file (`wrangler.jsonc`, or `wrangler.json`): read as JSON with
 * comments and trailing commas, and its `vars` object rewritten in place so every other line,
 * comments included, stays as the person wrote it.
 */

export class JsoncError extends Error {
  override readonly name = "JsoncError";
}

interface Token {
  readonly kind: "string" | "punct" | "comment" | "value";
  readonly start: number;
  readonly end: number;
}

function lex(text: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index] ?? "";
    const next = text[index + 1];
    const start = index;
    if (/\s/.test(char)) {
      index += 1;
    } else if (char === '"') {
      index += 1;
      while (index < text.length && text[index] !== '"') {
        index += text[index] === "\\" ? 2 : 1;
      }
      index += 1;
      tokens.push({ kind: "string", start, end: index });
    } else if (char === "/" && next === "/") {
      const newline = text.indexOf("\n", index);
      index = newline === -1 ? text.length : newline;
      tokens.push({ kind: "comment", start, end: index });
    } else if (char === "/" && next === "*") {
      const close = text.indexOf("*/", index + 2);
      index = close === -1 ? text.length : close + 2;
      tokens.push({ kind: "comment", start, end: index });
    } else if ("{}[]:,".includes(char)) {
      index += 1;
      tokens.push({ kind: "punct", start, end: index });
    } else {
      while (index < text.length && !/[\s{}[\]:,"/]/.test(text[index] ?? "")) index += 1;
      tokens.push({ kind: "value", start, end: index });
    }
  }
  return tokens;
}

/** The text without comments and trailing commas: plain JSON. */
export function stripJsonc(text: string): string {
  const code = lex(text).filter((token) => token.kind !== "comment");
  let out = "";
  code.forEach((token, i) => {
    const value = text.slice(token.start, token.end);
    const after = code[i + 1];
    const trailing =
      value === "," &&
      after !== undefined &&
      (text[after.start] === "}" || text[after.start] === "]");
    if (!trailing) out += `${value} `;
  });
  return out;
}

export function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(stripJsonc(text)) as unknown;
  } catch (error) {
    throw new JsoncError(`not valid JSON with comments: ${(error as Error).message}`);
  }
}

/** The span of the top-level `"vars": { … }` object, or `null` when there is none. */
function varsSpan(text: string): { start: number; end: number } | null {
  const code = lex(text).filter((token) => token.kind !== "comment");
  let depth = 0;
  for (let i = 0; i < code.length; i += 1) {
    const token = code[i];
    if (token === undefined) break;
    const value = text.slice(token.start, token.end);
    if (
      depth === 1 &&
      token.kind === "string" &&
      value === '"vars"' &&
      text[code[i + 1]?.start ?? -1] === ":" &&
      text[code[i + 2]?.start ?? -1] === "{"
    ) {
      const open = code[i + 2];
      if (open === undefined) break;
      let inner = 0;
      for (let j = i + 2; j < code.length; j += 1) {
        const at = text[code[j]?.start ?? -1];
        if (at === "{" || at === "[") inner += 1;
        if (at === "}" || at === "]") inner -= 1;
        if (inner === 0) {
          return { start: open.start, end: code[j]?.end ?? open.end };
        }
      }
      throw new JsoncError("the vars object is not closed");
    }
    if (token.kind === "punct" && (value === "{" || value === "[")) depth += 1;
    if (token.kind === "punct" && (value === "}" || value === "]")) depth -= 1;
  }
  return null;
}

/** The configuration's `vars` as written: a string, a number or a JSON value each. */
function rawVars(text: string): Record<string, unknown> {
  const config = parseJsonc(text);
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new JsoncError("the configuration is not an object");
  }
  const vars = (config as { vars?: unknown }).vars;
  if (vars === undefined) return {};
  if (typeof vars !== "object" || vars === null || Array.isArray(vars)) {
    throw new JsoncError("vars is not an object");
  }
  return vars as Record<string, unknown>;
}

/** The configuration's string `vars` (the only kind Kiwi reads); others are left out. */
export function readVars(text: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(rawVars(text)).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

function render(vars: Readonly<Record<string, unknown>>, indent: string): string {
  const lines = Object.entries(vars).map(
    ([key, value]) => `${indent}  ${JSON.stringify(key)}: ${JSON.stringify(value)},`,
  );
  return lines.length === 0 ? "{}" : `{\n${lines.join("\n")}\n${indent}}`;
}

/**
 * The configuration with `changes` merged into its `vars` (existing keys keep their place,
 * new ones are appended, every other value is kept as written, numbers and JSON included);
 * the rest of the text is unchanged.
 */
export function withVars(text: string, changes: Readonly<Record<string, string>>): string {
  const merged = { ...rawVars(text), ...changes };
  const span = varsSpan(text);
  if (span === null) {
    const open = lex(text).find((token) => token.kind === "punct");
    if (open === undefined || text[open.start] !== "{") {
      throw new JsoncError("the configuration is not an object");
    }
    const at = open.end;
    return `${text.slice(0, at)}\n  "vars": ${render(merged, "  ")},${text.slice(at)}`;
  }
  const lineStart = text.lastIndexOf("\n", span.start) + 1;
  const indent = /^\s*/.exec(text.slice(lineStart, span.start))?.[0] ?? "";
  return `${text.slice(0, span.start)}${render(merged, indent)}${text.slice(span.end)}`;
}
