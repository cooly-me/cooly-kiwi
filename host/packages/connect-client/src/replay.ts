import type { Clock, ReplayGuard } from "./types.js";
import { systemClock } from "./types.js";

/**
 * A `ReplayGuard` held in memory, for a single process (the Node adapter, tests). A
 * deployment spread over many isolates backs the guard with its coordinator instead.
 */
export class MemoryReplayGuard implements ReplayGuard {
  private readonly seen = new Map<string, number>();

  constructor(private readonly clock: Clock = systemClock) {}

  async claim(id: string, expiresAtSeconds: number): Promise<boolean> {
    const now = Math.floor(this.clock.now() / 1000);
    for (const [key, expiry] of this.seen) if (expiry < now) this.seen.delete(key);
    if (this.seen.has(id)) return false;
    this.seen.set(id, expiresAtSeconds);
    return true;
  }
}
