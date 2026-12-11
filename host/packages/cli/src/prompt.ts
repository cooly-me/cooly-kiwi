import { UsageError } from "./deployment.js";
import type { Io } from "./io.js";

/**
 * One of `items`: the only one, or the one the person picks by number. Without a terminal,
 * several items are a usage error naming the flag that picks one.
 */
export async function choose<T>(
  io: Io,
  what: string,
  items: readonly T[],
  label: (item: T) => string,
  flag: string,
): Promise<T> {
  const [first] = items;
  if (first === undefined) {
    throw new UsageError(`there is no ${what} to choose`);
  }
  if (items.length === 1) {
    return first;
  }
  if (!io.interactive) {
    throw new UsageError(`there are ${items.length} of ${what}s: pass ${flag}`);
  }
  io.err(`Choose the ${what}:`);
  items.forEach((item, index) => io.err(`  ${index + 1}. ${label(item)}`));
  for (;;) {
    const answer = Number((await io.ask(`Number (1-${items.length}): `)).trim());
    const chosen = Number.isInteger(answer) ? items[answer - 1] : undefined;
    if (chosen !== undefined) {
      return chosen;
    }
  }
}
