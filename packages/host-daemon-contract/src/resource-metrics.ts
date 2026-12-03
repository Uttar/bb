import { z } from "zod";

export const resourceMetricsUnavailable = { status: "unavailable" } as const;

const unavailable = z.object({ status: z.literal("unavailable") }).strict();
const measurement = z.object({
  status: z.literal("available"),
  sampledAt: z.iso.datetime(),
  windowMs: z.number().positive().max(60_000),
});
const bytes = z.number().int().nonnegative();

export const hostMetricsSchema = z.discriminatedUnion("status", [
  unavailable,
  measurement
    .extend({
      cpuPercent: z.number().min(0).max(100),
      memoryAvailableBytes: bytes,
      memoryTotalBytes: bytes,
      volumeAvailableBytes: bytes,
      volumeTotalBytes: bytes,
    })
    .strict(),
]);

export const runtimeMetricsSchema = z.discriminatedUnion("status", [
  unavailable,
  measurement
    .extend({
      coverage: z.literal("live-tree"),
      cpuTimeMs: z.number().nonnegative(),
      rssBytes: bytes,
      processCount: z.number().int().positive(),
    })
    .strict(),
]);

export type HostMetrics = z.infer<typeof hostMetricsSchema>;
export type RuntimeMetrics = z.infer<typeof runtimeMetricsSchema>;

const id = z.string().min(1).max(128);

export const hostMetricsCommandSchema = z
  .object({
    type: z.literal("environment.host_metrics"),
    workspacePath: z.string().min(1).max(4096),
  })
  .strict();

export const runtimeMetricsCommandSchema = z
  .object({
    type: z.literal("thread.runtime_metrics"),
    environmentId: id,
    threadId: id,
  })
  .strict();
