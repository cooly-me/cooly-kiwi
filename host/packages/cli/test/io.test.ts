import { describe, expect, it } from "vitest";
import { processIo } from "../src/io.js";

describe("the process's Io", () => {
  it("receives an OAuth redirect on the loopback address, before or after it waits", async () => {
    const loopback = await processIo().listenLoopback();
    try {
      const early = await fetch(`http://127.0.0.1:${loopback.port}/callback?code=a&state=s`);
      expect(early.status).toBe(200);
      expect((await loopback.next(1_000)).searchParams.get("code")).toBe("a");
      const waiting = loopback.next(1_000);
      expect((await fetch(`http://127.0.0.1:${loopback.port}/other`)).status).toBe(404);
      await fetch(`http://127.0.0.1:${loopback.port}/callback?code=b`);
      const late = await waiting;
      expect(late.toString()).toBe(`http://127.0.0.1:${loopback.port}/callback?code=b`);
      await expect(loopback.next(10)).rejects.toThrow("no sign-in arrived in time");
    } finally {
      await loopback.close();
    }
  });

  it("runs a command with standard input and reports how it ended", async () => {
    const io = processIo();
    const ok = await io.run(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
      input: "piped",
    });
    expect(ok).toEqual({ code: 0, stdout: "piped", stderr: "" });
    const failed = await io.run(process.execPath, ["-e", "process.exit(3)"]);
    expect(failed.code).toBe(3);
  });
});
