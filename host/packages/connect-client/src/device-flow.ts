import { z } from "zod";
import { ConnectError } from "./errors.js";
import { GITHUB_DOT_COM, type GitHubEndpoints } from "./github.js";
import { systemClock, type Clock, type Fetch } from "./types.js";

export interface DeviceAuthorization {
  deviceCode: string;
  /** Shown to the person, who enters it at `verificationUri`. */
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

const deviceCodeResponse = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string().url(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive(),
});

const pollResponse = z.union([
  z.object({ access_token: z.string().min(1) }),
  z.object({ error: z.string(), interval: z.number().int().positive().optional() }),
]);

export interface DeviceFlowOptions {
  /** The GitHub App's client id (public; the device flow needs no secret). */
  clientId: string;
  endpoints?: GitHubEndpoints;
  fetch?: Fetch;
}

const headers = Object.freeze({
  accept: "application/json",
  "content-type": "application/json",
  "user-agent": "kiwi-connect",
});

/** POST /login/device/code: starts GitHub's device flow. */
export async function startDeviceFlow(options: DeviceFlowOptions): Promise<DeviceAuthorization> {
  const fetch = options.fetch ?? globalThis.fetch;
  const endpoints = options.endpoints ?? GITHUB_DOT_COM;
  const response = await fetch(`${endpoints.web}/login/device/code`, {
    method: "POST",
    headers,
    body: JSON.stringify({ client_id: options.clientId }),
  });
  if (!response.ok) {
    throw new ConnectError(
      "device_flow_failed",
      `GitHub refused the device flow (${response.status})`,
      response.status,
    );
  }
  const parsed = deviceCodeResponse.safeParse(await response.json());
  if (!parsed.success) {
    throw new ConnectError(
      "device_flow_failed",
      "GitHub answered the device flow with an unexpected shape",
    );
  }
  const data = parsed.data;
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    expiresIn: data.expires_in,
    interval: data.interval,
  };
}

export interface PollOptions extends DeviceFlowOptions {
  authorization: DeviceAuthorization;
  clock?: Clock;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Polls POST /login/oauth/access_token until the person approves, honouring `interval`
 * and `slow_down`, and returns the user token. Denial, expiry and every other error end
 * the flow with a `device_flow_failed` error naming GitHub's code.
 */
export async function pollDeviceFlow(options: PollOptions): Promise<string> {
  const fetch = options.fetch ?? globalThis.fetch;
  const endpoints = options.endpoints ?? GITHUB_DOT_COM;
  const clock = options.clock ?? systemClock;
  const sleep = options.sleep ?? defaultSleep;
  const { authorization } = options;
  const deadline = clock.now() + authorization.expiresIn * 1000;
  let interval = authorization.interval;
  for (;;) {
    await sleep(interval * 1000);
    if (clock.now() > deadline) {
      throw new ConnectError("device_flow_failed", "the device code expired (expired_token)");
    }
    const response = await fetch(`${endpoints.web}/login/oauth/access_token`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        client_id: options.clientId,
        device_code: authorization.deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    });
    if (!response.ok) {
      throw new ConnectError(
        "device_flow_failed",
        `GitHub refused the device flow (${response.status})`,
        response.status,
      );
    }
    const parsed = pollResponse.safeParse(await response.json());
    if (!parsed.success) {
      throw new ConnectError(
        "device_flow_failed",
        "GitHub answered the device flow with an unexpected shape",
      );
    }
    const data = parsed.data;
    if ("access_token" in data) return data.access_token;
    if (data.error === "authorization_pending") continue;
    if (data.error === "slow_down") {
      interval = data.interval ?? interval + 5;
      continue;
    }
    throw new ConnectError("device_flow_failed", `the device flow ended (${data.error})`);
  }
}
