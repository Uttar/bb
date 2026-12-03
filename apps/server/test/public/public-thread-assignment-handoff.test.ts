import {
  getThread,
  listLiveThreadsInEnvironment,
  listQueuedThreadMessages,
} from "@bb/db";
import { sql } from "drizzle-orm";
import { threadScope } from "@bb/domain";
import { threadAssignmentHandoffReceiptSchema } from "@bb/server-contract";
import { describe, expect, it } from "vitest";
import { readJson } from "../helpers/json.js";
import {
  seedEnvironment,
  seedEvent,
  seedHostSession,
  seedProjectWithSource,
  seedQueuedMessage,
  seedThread,
  seedThreadStop,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

function fixture(harness: TestAppHarness, stopped = true, acked = true) {
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
  });
  const source = seedThread(harness.deps, {
    environmentId: environment.id,
    projectId: project.id,
    providerId: "codex",
    status: "idle",
  });
  seedEvent(harness.deps, {
    threadId: source.id,
    environmentId: environment.id,
    sequence: 1,
    type: "client/turn/requested",
    scope: threadScope(),
    data: {
      direction: "outbound",
      requestId: "creq_23456789ab",
      input: [{ type: "text", text: "Original assignment" }],
      target: { kind: "new-turn" },
      execution: {
        model: "gpt-5",
        serviceTier: "default",
        reasoningLevel: "medium",
        permissionMode: "accept-edits",
        source: "client/turn/requested",
      },
      initiator: "user",
      senderThreadId: null,
      request: { method: "turn/start", params: {} },
      source: "tell",
    },
  });
  if (stopped) {
    seedThreadStop(harness.deps, { threadId: source.id, acked });
    seedEvent(harness.deps, {
      threadId: source.id,
      environmentId: environment.id,
      sequence: 2,
      type: "system/thread/interrupted",
      scope: threadScope(),
      data: { reason: "manual-stop" },
    });
  }
  return {
    projectId: project.id,
    sourceThreadId: source.id,
    environmentId: environment.id,
    requestId: "test-request",
    prompt: "Continue the same assignment",
  };
}

function post(harness: TestAppHarness, path: string, body: object) {
  return harness.app.request(`/api/v1/threads${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("atomic thread assignment handoff", () => {
  it("reports the contract version without a thread lookup", async () => {
    await withTestHarness(async (harness) => {
      const response = await harness.app.request(
        "/api/v1/threads/assignment-handoff",
      );
      expect(response.status).toBe(200);
      expect(await readJson(response)).toEqual({ version: 1 });
    });
  });

  it("durably queues one successor across concurrent calls and rejects changes to the intent", async () => {
    await withTestHarness(async (harness) => {
      const input = fixture(harness);
      const responses = await Promise.all(
        Array.from({ length: 3 }, () =>
          post(harness, "/assignment-handoff/v1", input),
        ),
      );
      expect(responses.map((response) => response.status)).toEqual([
        200, 200, 200,
      ]);
      const receipts = await Promise.all(responses.map(readJson));
      expect(receipts[1]).toEqual(receipts[0]);
      expect(receipts[2]).toEqual(receipts[0]);
      const threads = listLiveThreadsInEnvironment(harness.db, input);
      const successor = threads.find(
        (thread) => thread.id !== input.sourceThreadId,
      )!;
      expect(threads).toHaveLength(2);
      expect(receipts[0]).toMatchObject({ successorThreadId: successor.id });
      expect(successor).toMatchObject({
        sourceThreadId: input.sourceThreadId,
        providerId: "codex",
      });
      expect(listQueuedThreadMessages(harness.db, successor.id)).toEqual([
        expect.objectContaining({
          permissionMode: "accept-edits",
          model: "gpt-5",
        }),
      ]);
      expect(
        getThread(harness.db, input.sourceThreadId)?.archivedAt,
      ).toBeNull();

      const changed = await post(harness, "/assignment-handoff/v1", {
        ...input,
        prompt: "Different intent",
      });
      expect(changed.status).toBe(409);
      expect(await readJson(changed)).toMatchObject({
        code: "handoff_request_mismatch",
      });
      const second = await post(harness, "/assignment-handoff/v1", {
        ...input,
        requestId: "another-request",
      });
      expect(second.status).toBe(409);
      expect(await readJson(second)).toMatchObject({
        code: "handoff_already_transferred",
      });
      expect(listLiveThreadsInEnvironment(harness.db, input)).toHaveLength(2);
    });
  });

  it("arbitrates ordinary spawn and handoff in either order", async () => {
    await withTestHarness(async (harness) => {
      for (const spawnFirst of [true, false]) {
        const input = fixture(harness);
        const spawn = () =>
          post(harness, "", {
            projectId: input.projectId,
            environment: { type: "reuse", environmentId: input.environmentId },
            origin: "app",
            providerId: "codex",
            model: "gpt-5",
            input: [{ type: "text", text: "Ordinary spawn", mentions: [] }],
            sendAt: Date.now() + 3_600_000,
          });
        const handoff = () => post(harness, "/assignment-handoff/v1", input);
        if (spawnFirst) {
          expect((await spawn()).status).toBe(201);
          const denied = await handoff();
          expect(denied.status).toBe(409);
          expect(await readJson(denied)).toMatchObject({
            code: "handoff_environment_busy",
          });
        } else {
          const [allowed, denied] = await Promise.all([handoff(), spawn()]);
          expect(allowed.status).toBe(200);
          expect(denied.status).toBe(409);
          expect(await readJson(denied)).toMatchObject({
            code: "handoff_environment_busy",
          });
        }
        expect(listLiveThreadsInEnvironment(harness.db, input)).toHaveLength(2);
      }
    });
  });

  it("protects the first prompt and releases a cancelled successor's reservation", async () => {
    await withTestHarness(async (harness) => {
      const input = fixture(harness);
      const response = await post(harness, "/assignment-handoff/v1", input);
      expect(response.status).toBe(200);
      const receipt = threadAssignmentHandoffReceiptSchema.parse(
        await readJson(response),
      );
      const queued = listQueuedThreadMessages(
        harness.db,
        receipt.successorThreadId,
      );
      expect(queued).toHaveLength(1);
      const followUp = await post(
        harness,
        `/${receipt.successorThreadId}/send`,
        {
          mode: "start",
          input: [{ type: "text", text: "Premature input", mentions: [] }],
        },
      );
      expect(followUp.status).toBe(409);
      expect(await readJson(followUp)).toMatchObject({
        code: "handoff_start_pending",
      });
      const cancel = await harness.app.request(
        `/api/v1/threads/${receipt.successorThreadId}/queued-messages/${queued[0]!.id}`,
        { method: "DELETE" },
      );
      expect(cancel.status).toBe(200);
      const spawn = await post(harness, "", {
        projectId: input.projectId,
        environment: { type: "reuse", environmentId: input.environmentId },
        origin: "app",
        providerId: "codex",
        model: "gpt-5",
        input: [
          {
            type: "text",
            text: "Ordinary spawn after cancellation",
            mentions: [],
          },
        ],
        sendAt: Date.now() + 3_600_000,
      });
      expect(spawn.status).toBe(201);
      const replay = await post(harness, "/assignment-handoff/v1", input);
      expect(await readJson(replay)).toEqual(receipt);
    });
  });

  it("rolls back the successor and receipt when inserting the first message fails", async () => {
    await withTestHarness(async (harness) => {
      const input = fixture(harness);
      harness.db.run(
        sql.raw(`
        CREATE TEMP TRIGGER fail_assignment_first_message
        BEFORE INSERT ON queued_thread_messages
        BEGIN SELECT RAISE(ABORT, 'queue insertion failure'); END
      `),
      );
      const failed = await post(harness, "/assignment-handoff/v1", input);
      expect(failed.status).toBe(500);
      expect(
        listLiveThreadsInEnvironment(harness.db, input).map(({ id }) => id),
      ).toEqual([input.sourceThreadId]);
      harness.db.run(sql.raw("DROP TRIGGER fail_assignment_first_message"));

      const recovered = await post(harness, "/assignment-handoff/v1", input);
      expect(recovered.status).toBe(200);
      expect(listLiveThreadsInEnvironment(harness.db, input)).toHaveLength(2);
      const lostReply = await post(harness, "/assignment-handoff/v1", input);
      expect(await readJson(lostReply)).toEqual(await readJson(recovered));
    });
  });

  it("hides cross-project and hidden sources from an owner client", async () => {
    await withTestHarness(async (harness) => {
      const visible = fixture(harness);
      const other = fixture(harness);
      const crossProject = await post(harness, "/assignment-handoff/v1", {
        ...visible,
        projectId: other.projectId,
      });
      expect(crossProject.status).toBe(404);
      expect(await readJson(crossProject)).toMatchObject({
        code: "handoff_not_found",
      });
      const hidden = seedThread(harness.deps, {
        environmentId: visible.environmentId,
        projectId: visible.projectId,
        providerId: "codex",
        status: "idle",
        visibility: "hidden",
      });
      const hiddenSource = await post(harness, "/assignment-handoff/v1", {
        ...visible,
        sourceThreadId: hidden.id,
      });
      expect(hiddenSource.status).toBe(404);
      expect(listLiveThreadsInEnvironment(harness.db, visible)).toHaveLength(2);
    });
  });

  it.each(["unstopped", "unacknowledged", "queued", "occupied"] as const)(
    "leaves both the thread and successor set untouched when %s",
    async (condition) => {
      await withTestHarness(async (harness) => {
        const input = fixture(
          harness,
          condition !== "unstopped",
          condition !== "unacknowledged",
        );
        if (condition === "queued") {
          seedQueuedMessage(harness.deps, {
            threadId: input.sourceThreadId,
            content: [
              { type: "text", text: "Existing queued message", mentions: [] },
            ],
          });
        }
        if (condition === "occupied") {
          seedThread(harness.deps, {
            environmentId: input.environmentId,
            projectId: input.projectId,
            providerId: "codex",
            status: "starting",
          });
        }
        const before = listLiveThreadsInEnvironment(harness.db, input);
        const response = await post(harness, "/assignment-handoff/v1", input);
        expect(response.status).toBe(409);
        expect(listLiveThreadsInEnvironment(harness.db, input)).toEqual(before);
      });
    },
  );
});
