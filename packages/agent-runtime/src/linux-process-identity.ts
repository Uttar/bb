import { readFileSync } from "node:fs";

export function parseLinuxProcessIdentity(stat: string) {
  const close = stat.lastIndexOf(")");
  if (close === -1) return null;
  const fields = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/u);
  const state = fields[0];
  const parentPid = Number(fields[1]);
  const startTicks = fields[19];
  if (
    !state ||
    state === "Z" ||
    state === "X" ||
    !Number.isSafeInteger(parentPid) ||
    parentPid < 0 ||
    startTicks === undefined ||
    !/^\d+$/u.test(startTicks)
  )
    return null;
  const cpuTicks = Number(fields[11]) + Number(fields[12]);
  if (!Number.isSafeInteger(cpuTicks) || cpuTicks < 0) return null;
  return { parentPid, startTicks, cpuTicks };
}

export function captureLinuxChildStart(pid: number | undefined): string | null {
  if (process.platform !== "linux" || pid === undefined) return null;
  try {
    const identity = parseLinuxProcessIdentity(
      readFileSync("/proc/" + pid + "/stat", "utf8"),
    );
    return identity?.parentPid === process.pid ? identity.startTicks : null;
  } catch {
    return null;
  }
}
