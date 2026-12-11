/**
 * `cloudflare:workers` for Node. The OAuth library imports `WorkerEntrypoint` to recognise
 * handler classes; the server passes it plain handler objects, so on Node a stand-in class
 * is enough. The Node adapter maps the module to this file (its bundle and its tests).
 */
export class WorkerEntrypoint<Env = unknown> {
  constructor(
    readonly ctx: unknown,
    readonly env: Env,
  ) {}
}
