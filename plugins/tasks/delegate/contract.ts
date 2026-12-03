import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { idSchema } from "../shared/contract";

const threadIdSchema = z.string().startsWith("thr_");

export const delegationRpcContract = defineRpcContract({
  delegate: {
    input: z
      .object({
        taskId: idSchema,
        presetId: idSchema,
        extraInstructions: z.string().optional(),
      })
      .strict(),
    output: z.object({ threadId: threadIdSchema }).strict(),
  },
  taskThreadsAttach: {
    input: z.object({ taskId: idSchema, threadId: threadIdSchema }).strict(),
    output: z.object({ threadId: threadIdSchema }).strict(),
  },
  taskThreadsDetach: {
    input: z.object({ taskId: idSchema, threadId: threadIdSchema }).strict(),
    output: z.object({ threadId: threadIdSchema }).strict(),
  },
});

export type DelegationRpcContract = typeof delegationRpcContract;

const claimTargetSchema = z.strictObject({
  taskId: idSchema,
  threadId: threadIdSchema,
  projectId: z.string().startsWith("proj_"),
});

export const taskClaimRpcContract = defineRpcContract({
  "tasks.v1.claim": {
    experimental_description:
      "Atomically start and attach a backlog or todo task to an existing thread in its linked BB project.",
    input: claimTargetSchema,
    output: z.discriminatedUnion("ok", [
      claimTargetSchema.extend({ ok: z.literal(true) }),
      z.strictObject({
        ok: z.literal(false),
        error: z.strictObject({
          code: z.enum(["claim_conflict", "project_mismatch"]),
          message: z.string(),
        }),
      }),
    ]),
  },
});
