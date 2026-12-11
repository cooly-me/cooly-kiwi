/** A value that survives `JSON.stringify` and `JSON.parse` unchanged. */
export type JsonValue =
  string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export function parseJson(text: string): JsonValue {
  return JSON.parse(text) as JsonValue;
}
