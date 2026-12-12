/**
 * A Node deployment's environment file: `NAME=value` lines, as systemd's `EnvironmentFile=`,
 * `docker run --env-file` and `kiwi serve --env-file` read them. Docker takes a value
 * verbatim and systemd strips quotes and whitespace and reads backslashes, so a value is
 * written only when all of them read the same text: no quotes, backslashes, control
 * characters or surrounding spaces. (Secrets, which can hold anything, are files under the
 * data directory instead.) Lines are updated in place, so comments and the order stay as the
 * person wrote them.
 */

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export class EnvFileError extends Error {
  override readonly name = "EnvFileError";
}

function unquote(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1);
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value
      .slice(1, -1)
      .replace(/\\(["\\n])/g, (_, char: string) => (char === "n" ? "\n" : char));
  }
  return value;
}

/** Whether a line sets `name`, and the value it sets. */
function entry(line: string): [string, string] | null {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return null;
  const body = trimmed.startsWith("export ") ? trimmed.slice(7).trimStart() : trimmed;
  const equals = body.indexOf("=");
  if (equals <= 0) return null;
  const name = body.slice(0, equals).trim();
  return NAME.test(name) ? [name, unquote(body.slice(equals + 1))] : null;
}

export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const found = entry(line);
    if (found !== null) values[found[0]] = found[1];
  }
  return values;
}

/** The value as written: unchanged, or refused when the readers would not agree on it. */
export function formatValue(name: string, value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/["'\\\u0000-\u001f\u007f]/.test(value) || value.trim() !== value) {
    throw new EnvFileError(
      `${name}'s value cannot go in an environment file that systemd and Docker both read verbatim (quotes, backslashes, line breaks or surrounding spaces)`,
    );
  }
  return value;
}

/** The file with each of `changes` set: its line replaced where it has one, appended otherwise. */
export function withEntries(text: string, changes: Readonly<Record<string, string>>): string {
  for (const name of Object.keys(changes)) {
    if (!NAME.test(name)) throw new EnvFileError(`${name} is not a variable name`);
  }
  const wanted = new Map(Object.entries(changes));
  const seen = new Set<string>();
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const updated = lines.map((line) => {
    const found = entry(line);
    const value = found === null ? undefined : wanted.get(found[0]);
    if (found === null || value === undefined) return line;
    seen.add(found[0]);
    return `${found[0]}=${formatValue(found[0], value)}`;
  });
  for (const [name, value] of wanted) {
    if (!seen.has(name)) updated.push(`${name}=${formatValue(name, value)}`);
  }
  return `${updated.join("\n")}\n`;
}
