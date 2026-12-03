import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { open, opendir, readFile, statfs } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseLinuxProcessIdentity } from "@bb/agent-runtime";
import {
  hostMetricsSchema,
  resourceMetricsUnavailable,
  runtimeMetricsSchema,
  type HostMetrics,
  type RuntimeMetrics,
} from "@bb/host-daemon-contract";
import type { AgentRuntime } from "@bb/agent-runtime";

type ThreadProcessIdentity = NonNullable<
  ReturnType<NonNullable<AgentRuntime["getThreadProcessIdentity"]>>
>;

const TTL_MS = 60_000;
const WINDOW_MS = 200;
const MAX_IN_FLIGHT = 4;
const MAX_SAMPLES_PER_MINUTE = 32;
const MAX_PROCESSES = 64;
const MAX_TASKS = 128;

interface CacheEntry<T> {
  expiresAt: number;
  result: Promise<T | null>;
}

interface TreeMetric {
  identity: string;
  cpuTicks: number;
  rssBytes: number;
}

async function readPrefix(path: string, limit: number): Promise<string> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(limit);
    const { bytesRead } = await file.read(buffer);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

async function readHostCpu() {
  const line = (await readPrefix("/proc/stat", 512)).split("\n")[0];
  const fields = line?.match(/^cpu\s+((?:\d+\s+){7}\d+)/u)?.[1];
  if (!fields) throw new Error("Missing CPU counters");
  const counters = fields.trim().split(/\s+/u).map(Number);
  const total = counters.reduce((sum, counter) => sum + counter, 0);
  return { idle: (counters[3] ?? 0) + (counters[4] ?? 0), total };
}

function readKilobytes(
  contents: string,
  key: "VmRSS" | "MemAvailable" | "MemTotal",
) {
  const value = new RegExp("^" + key + ":\\s+(\\d+) kB$", "mu").exec(
    contents,
  )?.[1];
  if (value === undefined) throw new Error("Missing memory counter");
  return Number(value) * 1024;
}

async function sampleHost() {
  const started = performance.now();
  const first = await readHostCpu();
  await delay(WINDOW_MS);
  const second = await readHostCpu();
  const total = second.total - first.total;
  const idle = second.idle - first.idle;
  if (total <= 0 || idle < 0 || idle > total) return null;
  const memory = await readPrefix("/proc/meminfo", 8192);
  return {
    sampledAt: new Date().toISOString(),
    windowMs: performance.now() - started,
    cpuPercent: (100 * (total - idle)) / total,
    memoryAvailableBytes: readKilobytes(memory, "MemAvailable"),
    memoryTotalBytes: readKilobytes(memory, "MemTotal"),
  };
}

async function measureVolume(workspacePath: string) {
  if (!isAbsolute(workspacePath)) return null;
  const volume = await statfs(workspacePath, { bigint: true });
  const available = Number(volume.bavail * volume.bsize);
  const total = Number(volume.blocks * volume.bsize);
  if (
    !Number.isSafeInteger(available) ||
    !Number.isSafeInteger(total) ||
    available < 0 ||
    total <= 0 ||
    available > total
  )
    return null;
  return { volumeAvailableBytes: available, volumeTotalBytes: total };
}

const run = promisify(execFile);
let clockTicksPerSecond: Promise<number | null> | undefined;

function getClockTicksPerSecond(): Promise<number | null> {
  clockTicksPerSecond ??= run("/usr/bin/getconf", ["CLK_TCK"], {
    timeout: 500,
    maxBuffer: 128,
  })
    .then(({ stdout }) => {
      const ticks = Number(stdout.trim());
      return Number.isSafeInteger(ticks) && ticks > 0 ? ticks : null;
    })
    .catch(() => null);
  return clockTicksPerSecond;
}

async function readIdentity(pid: number) {
  return parseLinuxProcessIdentity(
    await readFile("/proc/" + pid + "/stat", "utf8"),
  );
}

async function readTree(root: { pid: number; startTicks: string }) {
  const pending = [{ pid: root.pid, parentPid: process.pid }];
  const metrics = new Map<number, TreeMetric>();
  let taskCount = 0;
  for (const { pid, parentPid } of pending) {
    if (metrics.has(pid) || pending.length > MAX_PROCESSES) return null;
    const directory = "/proc/" + pid;
    const identity = await readIdentity(pid);
    if (
      !identity ||
      identity.parentPid !== parentPid ||
      (pid === root.pid && identity.startTicks !== root.startTicks)
    )
      return null;

    const tasks = await opendir(directory + "/task");
    for await (const task of tasks) {
      if (++taskCount > MAX_TASKS || !/^\d+$/u.test(task.name)) return null;
      const children = await readPrefix(
        directory + "/task/" + task.name + "/children",
        1024,
      );
      if (children.length >= 1024) return null;
      for (const token of children.trim().split(/\s+/u)) {
        if (token === "") continue;
        const child = Number(token);
        if (!Number.isSafeInteger(child) || child <= 0) return null;
        pending.push({ pid: child, parentPid: pid });
        if (pending.length > MAX_PROCESSES) return null;
      }
    }

    const rssBytes = readKilobytes(
      await readPrefix(directory + "/status", 8192),
      "VmRSS",
    );
    const updated = await readIdentity(pid);
    if (
      !updated ||
      identity.startTicks !== updated.startTicks ||
      identity.parentPid !== updated.parentPid
    )
      return null;
    metrics.set(pid, {
      identity: parentPid + ":" + identity.startTicks,
      cpuTicks: updated.cpuTicks,
      rssBytes,
    });
  }
  for (const [pid, metric] of metrics) {
    const current = await readIdentity(pid);
    if (
      !current ||
      metric.identity !== current.parentPid + ":" + current.startTicks
    )
      return null;
  }
  return metrics;
}

async function sampleRuntime(root: {
  pid: number;
  startTicks: string;
}): Promise<RuntimeMetrics | null> {
  const ticksPerSecond = await getClockTicksPerSecond();
  if (!ticksPerSecond) return null;
  const started = performance.now();
  const first = await readTree(root);
  if (!first) return null;
  await delay(WINDOW_MS);
  const second = await readTree(root);
  if (!second || second.size !== first.size) return null;
  let cpuTicks = 0;
  let rssBytes = 0;
  for (const [pid, after] of second) {
    const before = first.get(pid);
    if (
      !before ||
      before.identity !== after.identity ||
      before.cpuTicks > after.cpuTicks
    )
      return null;
    cpuTicks += after.cpuTicks - before.cpuTicks;
    rssBytes += after.rssBytes;
  }
  const parsed = runtimeMetricsSchema.safeParse({
    status: "available",
    coverage: "live-tree",
    sampledAt: new Date().toISOString(),
    windowMs: performance.now() - started,
    cpuTimeMs: (cpuTicks * 1000) / ticksPerSecond,
    rssBytes,
    processCount: second.size,
  });
  return parsed.success ? parsed.data : null;
}

export class ResourceMetrics {
  private readonly machine = new Map<
    string,
    CacheEntry<NonNullable<Awaited<ReturnType<typeof sampleHost>>>>
  >();
  private readonly volumes = new Map<
    string,
    CacheEntry<NonNullable<Awaited<ReturnType<typeof measureVolume>>>>
  >();
  private readonly runtimes = new Map<
    AbortSignal,
    CacheEntry<RuntimeMetrics>
  >();
  private readonly started: number[] = [];
  private inFlight = 0;

  private async cached<K, T>(
    cache: Map<K, CacheEntry<T>>,
    key: K,
    read: () => Promise<T | null>,
    generation?: AbortSignal,
  ): Promise<T | null> {
    const now = performance.now();
    const current = cache.get(key);
    if (generation?.aborted) return null;
    if (current && current.expiresAt > now) {
      const result = await current.result;
      return !generation?.aborted && performance.now() < current.expiresAt
        ? result
        : null;
    }
    while (this.started[0] !== undefined && this.started[0] <= now - TTL_MS)
      this.started.shift();
    if (
      this.inFlight >= MAX_IN_FLIGHT ||
      this.started.length >= MAX_SAMPLES_PER_MINUTE
    )
      return null;
    this.inFlight++;
    this.started.push(now);
    const result = read()
      .catch(() => null)
      .finally(() => {
        this.inFlight--;
      });
    const entry = { result, expiresAt: now + TTL_MS };
    cache.set(key, entry);
    const forget = () => {
      clearTimeout(expire);
      generation?.removeEventListener("abort", forget);
      if (cache.get(key) === entry) cache.delete(key);
    };
    const expire = setTimeout(forget, TTL_MS).unref();
    generation?.addEventListener("abort", forget, { once: true });
    const measurement = await result;
    return !generation?.aborted && performance.now() < entry.expiresAt
      ? measurement
      : null;
  }

  async host(workspacePath: string): Promise<HostMetrics> {
    if (process.platform !== "linux") return resourceMetricsUnavailable;
    const [machine, volume] = await Promise.all([
      this.cached(this.machine, "machine", sampleHost),
      this.cached(this.volumes, workspacePath, () =>
        measureVolume(workspacePath),
      ),
    ]);
    if (!machine || !volume) return resourceMetricsUnavailable;
    const parsed = hostMetricsSchema.safeParse({
      status: "available",
      ...machine,
      ...volume,
    });
    return parsed.success ? parsed.data : resourceMetricsUnavailable;
  }

  async thread(
    getIdentity: () => ThreadProcessIdentity | null | undefined,
  ): Promise<RuntimeMetrics> {
    const root = getIdentity();
    if (!root || process.platform !== "linux")
      return resourceMetricsUnavailable;
    const metrics = await this.cached(
      this.runtimes,
      root.generation,
      () => sampleRuntime(root),
      root.generation,
    );
    if (!metrics || getIdentity()?.generation !== root.generation)
      return resourceMetricsUnavailable;
    try {
      const current = await readIdentity(root.pid);
      if (
        current?.startTicks !== root.startTicks ||
        current.parentPid !== process.pid ||
        getIdentity()?.generation !== root.generation
      )
        return resourceMetricsUnavailable;
      return metrics;
    } catch {
      return resourceMetricsUnavailable;
    }
  }
}
