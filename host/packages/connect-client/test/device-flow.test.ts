import { describe, expect, it } from "vitest";
import { pollDeviceFlow, startDeviceFlow, type DeviceAuthorization } from "../src/index.js";

function github(answers: unknown[]) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    bodies.push({
      url: request.url,
      ...(JSON.parse(await request.text()) as Record<string, unknown>),
    });
    return Response.json(answers.shift());
  };
  return { fetch, bodies };
}

const authorization: DeviceAuthorization = {
  deviceCode: "dc",
  userCode: "ABCD-1234",
  verificationUri: "https://github.com/login/device",
  expiresIn: 900,
  interval: 5,
};

describe("device flow", () => {
  it("starts with the App's client id only", async () => {
    const { fetch, bodies } = github([
      {
        device_code: "dc",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5,
      },
    ]);
    expect(await startDeviceFlow({ clientId: "Iv1.app", fetch })).toEqual(authorization);
    expect(bodies[0]).toEqual({
      url: "https://github.com/login/device/code",
      client_id: "Iv1.app",
    });
  });

  it("waits while pending, slows down when told, and returns the token", async () => {
    const { fetch, bodies } = github([
      { error: "authorization_pending" },
      { error: "slow_down", interval: 10 },
      { error: "slow_down" },
      { access_token: "ghu_token" },
    ]);
    const waits: number[] = [];
    let now = 0;
    const token = await pollDeviceFlow({
      clientId: "Iv1.app",
      authorization,
      fetch,
      clock: { now: () => now },
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
      },
    });
    expect(token).toBe("ghu_token");
    expect(waits).toEqual([5000, 5000, 10000, 15000]);
    expect(bodies[0]).toMatchObject({
      client_id: "Iv1.app",
      device_code: "dc",
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    expect(bodies[0]).not.toHaveProperty("client_secret");
  });

  it.each(["access_denied", "expired_token", "incorrect_device_code", "device_flow_disabled"])(
    "ends on %s",
    async (error) => {
      const { fetch } = github([{ error }]);
      await expect(
        pollDeviceFlow({ clientId: "Iv1.app", authorization, fetch, sleep: async () => {} }),
      ).rejects.toMatchObject({
        code: "device_flow_failed",
        message: expect.stringContaining(error),
      });
    },
  );

  it("stops once the device code has expired", async () => {
    const { fetch } = github(
      Array.from({ length: 1000 }, () => ({ error: "authorization_pending" })),
    );
    let now = 0;
    await expect(
      pollDeviceFlow({
        clientId: "Iv1.app",
        authorization: { ...authorization, expiresIn: 20 },
        fetch,
        clock: { now: () => now },
        sleep: async (ms) => {
          now += ms;
        },
      }),
    ).rejects.toMatchObject({ code: "device_flow_failed" });
  });
});
