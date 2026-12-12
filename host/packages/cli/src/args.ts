import { parseArgs, type ParseArgsConfig } from "node:util";
import { UsageError } from "./deployment.js";

type Options = NonNullable<ParseArgsConfig["options"]>;

/** Parses a command's arguments; an unknown flag or a missing value is a usage error. */
export function parse<O extends Options>(
  args: readonly string[],
  options: O,
): ReturnType<
  typeof parseArgs<{ args: string[]; options: O; allowPositionals: true; strict: true }>
> {
  try {
    return parseArgs({ args: [...args], options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

/** A whole positive number of a flag, or the default. */
export function positiveInteger(value: string | undefined, flag: string, fallback: number): number {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new UsageError(`${flag} is a whole number above zero`);
  }
  return number;
}
