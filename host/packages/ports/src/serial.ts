/**
 * Runs tasks one at a time, in arrival order. An actor whose work awaits I/O (a Durable
 * Object fetching from R2, a Node actor awaiting a hash) uses it where a step reads state,
 * awaits, then writes state that depends on what it read.
 */
export class SerialQueue {
  #tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T> | T): Promise<T> {
    const next = this.#tail.then(task, task);
    this.#tail = next.catch(() => undefined);
    return next;
  }
}
