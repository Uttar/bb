import { z } from "zod";

export const resourceMetricsVersionSchema = z
  .object({
    version: z.literal(1),
    daemonProtocolVersion: z.number().int().positive(),
  })
  .strict();

export type ResourceMetricsVersion = z.infer<
  typeof resourceMetricsVersionSchema
>;
