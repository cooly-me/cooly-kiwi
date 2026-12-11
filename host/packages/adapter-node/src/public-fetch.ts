import { lookup, type LookupAddress } from "node:dns";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { BlockList, isIP } from "node:net";
import {
  Agent,
  buildConnector,
  fetch as undiciFetch,
  getGlobalDispatcher,
  setGlobalDispatcher,
  type Dispatcher,
} from "undici";

/**
 * The Node counterpart of Cloudflare's `global_fetch_strictly_public`: outbound `fetch`
 * reaches public addresses only, so a Client ID Metadata Document URL (or any other URL a
 * caller names) can never reach the host's own network. Hosts the operator lists
 * (`KIWI_INTERNAL_HOSTS`, an identity provider on the private network) connect as usual on
 * the ports listed, and each endpoint the operator configures for one client (the S3
 * bucket, the AI endpoints) is reached by that client's own fetch only (`endpointFetch`):
 * that is how internal calls go "through bindings" here.
 */
export class PublicAddressPolicy {
  readonly #blocked = new BlockList();

  constructor() {
    for (const [network, prefix] of [
      ["0.0.0.0", 8],
      ["10.0.0.0", 8],
      ["100.64.0.0", 10],
      ["127.0.0.0", 8],
      ["169.254.0.0", 16],
      ["172.16.0.0", 12],
      ["192.0.0.0", 24],
      ["192.0.2.0", 24],
      ["192.168.0.0", 16],
      ["198.18.0.0", 15],
      ["198.51.100.0", 24],
      ["203.0.113.0", 24],
      ["224.0.0.0", 4],
      ["240.0.0.0", 4],
    ] as const) {
      this.#blocked.addSubnet(network, prefix, "ipv4");
    }
    for (const [network, prefix] of [
      // IPv4-compatible addresses (and ::, ::1); IPv4-mapped ones are checked as IPv4.
      ["::", 96],
      // NAT64 and 6to4 embed an IPv4 address that may be private.
      ["64:ff9b::", 96],
      ["64:ff9b:1::", 48],
      ["2002::", 16],
      ["100::", 64],
      ["2001:db8::", 32],
      ["fc00::", 7],
      ["fe80::", 10],
      ["ff00::", 8],
    ] as const) {
      this.#blocked.addSubnet(network, prefix, "ipv6");
    }
  }

  /** Whether `address` (an IP literal) is a public unicast address. */
  isPublic(address: string): boolean {
    const family = isIP(address);
    if (family === 0) {
      return false;
    }
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
    if (mapped !== undefined) {
      return this.isPublic(mapped);
    }
    return !this.#blocked.check(address, family === 4 ? "ipv4" : "ipv6");
  }
}

export class NotPublicError extends Error {
  override readonly name = "NotPublicError";
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/**
 * A DNS lookup (as `net.connect` takes it) that fails unless every address a name resolves
 * to is public, so DNS cannot point a public name at a private address.
 */
export function publicLookupOf(
  policy: PublicAddressPolicy,
): (hostname: string, options: { all?: boolean }, callback: LookupCallback) => void {
  return (hostname, options, callback) => {
    lookup(hostname, { all: true }, (error, addresses) => {
      if (error !== null) {
        callback(error, []);
        return;
      }
      if (addresses.length === 0 || addresses.some((entry) => !policy.isPublic(entry.address))) {
        callback(new NotPublicError(`${hostname} resolves to an address that is not public`), []);
        return;
      }
      const [first] = addresses;
      if (options.all === true || first === undefined) {
        callback(null, addresses);
      } else {
        callback(null, first.address, first.family);
      }
    });
  };
}

/**
 * Checks that an endpoint's host is public: an IP literal directly, a name by every
 * address it resolves to. Throws {@link NotPublicError}.
 */
export async function assertPublicEndpoint(endpoint: string): Promise<void> {
  const policy = new PublicAddressPolicy();
  const host = new URL(endpoint).hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) {
    if (!policy.isPublic(host)) {
      throw new NotPublicError(`${host} is not a public address`);
    }
    return;
  }
  await new Promise<void>((resolve, reject) => {
    publicLookupOf(policy)(host, { all: true }, (error) =>
      error === null ? resolve() : reject(error),
    );
  });
}

/**
 * Node HTTP agents for exporters that do not use `fetch` (the OpenTelemetry OTLP
 * exporters): every connection's addresses are checked as the strictly public fetch checks
 * them, so a destination named in governance never reaches the host's own network.
 */
export function publicHttpAgents(): (protocol: string) => HttpAgent | HttpsAgent {
  const lookup = publicLookupOf(new PublicAddressPolicy()) as never;
  return (protocol) =>
    protocol === "http:" ? new HttpAgent({ lookup }) : new HttpsAgent({ lookup });
}

/** A host the operator lets connections reach, on one port or on the default ones. */
export interface AllowedHost {
  /** Lower case, an IPv6 address without brackets. */
  readonly host: string;
  /** `null`: the default ports, 80 and 443. */
  readonly port: number | null;
}

function bare(host: string): string {
  return host.replace(/^\[|\]$/g, "").toLowerCase();
}

/** Reads `host`, `host:port`, `[v6]` or `[v6]:port`. */
export function parseAllowedHost(entry: string): AllowedHost {
  const trimmed = entry.trim();
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed);
  const plain = /^([^:[\]]+)(?::(\d+))?$/.exec(trimmed);
  const match = v6 ?? plain;
  const host = match?.[1];
  const port = match?.[2];
  if (host === undefined || (v6 === null && isIP(host) === 6)) {
    throw new Error(`${entry} is not host, host:port or [v6]:port`);
  }
  const number = port === undefined ? null : Number(port);
  if (number !== null && (!Number.isInteger(number) || number < 1 || number > 65_535)) {
    throw new Error(`${entry} names no valid port`);
  }
  return { host: bare(host), port: number };
}

/** The host and port a URL connects to. */
export function endpointHost(url: string): AllowedHost {
  const parsed = new URL(url);
  const port = parsed.port === "" ? (parsed.protocol === "https:" ? 443 : 80) : Number(parsed.port);
  return { host: bare(parsed.hostname), port };
}

/** Whether a connection to `hostname:port` is one of `allowed`. */
export function isAllowed(
  allowed: readonly AllowedHost[],
  hostname: string,
  port: number,
): boolean {
  const host = bare(hostname);
  return allowed.some(
    (entry) =>
      entry.host === host &&
      (entry.port === null ? port === 80 || port === 443 : entry.port === port),
  );
}

function portOf(options: { port: string; protocol: string }): number {
  return options.port === "" ? (options.protocol === "https:" ? 443 : 80) : Number(options.port);
}

/**
 * An undici agent whose connections reach public addresses only, except to `allow`ed hosts
 * and ports. Names are resolved once and every resolved address is checked, so DNS cannot
 * point a public name at a private address.
 */
export function strictlyPublicAgent(allow: readonly AllowedHost[] = []): Agent {
  const policy = new PublicAddressPolicy();
  const publicLookup = publicLookupOf(policy);
  const open = buildConnector({});
  const checked = buildConnector({ lookup: publicLookup as never });
  return new Agent({
    connect: (options, callback) => {
      const host = bare(options.hostname);
      if (isAllowed(allow, host, portOf(options))) {
        open(options, callback);
      } else if (isIP(host) !== 0 && !policy.isPublic(host)) {
        callback(new NotPublicError(`${host} is not a public address`), null);
      } else {
        checked(options, callback);
      }
    },
  });
}

/**
 * A `fetch` for one client the operator configured (the S3 bucket, an embedding or rerank
 * endpoint): it reaches that endpoint's host and port wherever it is, and everything else
 * strictly publicly. No other caller gets the exception.
 */
export function endpointFetch(endpoint: string): typeof globalThis.fetch {
  const dispatcher = strictlyPublicAgent([endpointHost(endpoint)]);
  return ((input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) =>
    undiciFetch(input, { ...init, dispatcher })) as unknown as typeof globalThis.fetch;
}

/**
 * Makes the process's `fetch` strictly public (with `allow`ed hosts and ports), and tells
 * the OAuth library so, which enables Client ID Metadata Documents exactly as the
 * compatibility flag does on Cloudflare. Returns a function that restores the previous
 * dispatcher.
 */
export function useStrictlyPublicFetch(allow: readonly AllowedHost[] = []): () => void {
  const previous: Dispatcher = getGlobalDispatcher();
  setGlobalDispatcher(strictlyPublicAgent(allow));
  const runtime = globalThis as {
    Cloudflare?: { compatibilityFlags?: Record<string, boolean> } | undefined;
  };
  const before = runtime.Cloudflare;
  runtime.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };
  return () => {
    setGlobalDispatcher(previous);
    runtime.Cloudflare = before;
  };
}
