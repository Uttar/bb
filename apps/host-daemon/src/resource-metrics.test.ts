import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { parseLinuxProcessIdentity } from "@bb/agent-runtime";
import { describe, expect, it } from "vitest";
import { ResourceMetrics } from "./resource-metrics.js";

describe.skipIf(process.platform !== "linux")("Linux resource metrics", () => {
  it("shares the sample and only measures the requested workspace volume", async () => {
    const metrics = new ResourceMetrics();
    const [first, second] = await Promise.all([
      metrics.host(tmpdir()),
      metrics.host(tmpdir()),
    ]);
    expect(first).toMatchObject({
      status: "available",
      cpuPercent: expect.any(Number),
      memoryTotalBytes: expect.any(Number),
      volumeTotalBytes: expect.any(Number),
    });
    expect(second).toEqual(first);
    expect(await metrics.host("/proc/self/no-such-workspace")).toEqual({
      status: "unavailable",
    });
  });

  it("discards a replaced generation and rejects a reused PID", async () => {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        stdio: "ignore",
      },
    );
    try {
      await once(child, "spawn");
      const pid = child.pid!;
      const identity = parseLinuxProcessIdentity(
        await readFile("/proc/" + pid + "/stat", "utf8"),
      )!;
      const metrics = new ResourceMetrics();
      const original = new AbortController();
      let root = {
        pid,
        startTicks: identity.startTicks,
        generation: original.signal,
      };
      const inFlight = metrics.thread(() => root);
      original.abort();
      root = { ...root, generation: new AbortController().signal };
      expect(await inFlight).toEqual({ status: "unavailable" });
      const sample = await metrics.thread(() => root);
      expect(sample).toMatchObject({
        status: "available",
        coverage: "live-tree",
        processCount: 1,
        cpuTimeMs: expect.any(Number),
        rssBytes: expect.any(Number),
      });
      expect(await metrics.thread(() => root)).toEqual(sample);
      root = {
        ...root,
        startTicks: "0",
        generation: new AbortController().signal,
      };
      expect(await metrics.thread(() => root)).toEqual({
        status: "unavailable",
      });
    } finally {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  });
});
