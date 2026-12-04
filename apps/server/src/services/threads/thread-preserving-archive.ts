import {
  archiveThreadPreservingEnvironment,
  getActivePendingInteractionForThread,
  getEnvironment,
  getHost,
  hasThreadStartTurnRequest,
  listActiveBackgroundTaskCountsByThreadIds,
  listQueuedThreadMessageCountsByThreadIds,
  unarchiveThread,
  type DbQueryConnection,
} from "@bb/db";
import type { ThreadPreservingArchiveResponse } from "@bb/server-contract";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { requirePublicThread } from "../lib/entity-lookup.js";
import { NotificationBuffer } from "../lib/notification-buffer.js";
import { hasLiveArchiveDependents } from "./thread-archive.js";

function resolveArchiveTarget(
  db: DbQueryConnection,
  threadId: string,
  action: "archive" | "unarchive",
) {
  const thread = requirePublicThread(db, threadId);
  if (thread.visibility !== "visible") {
    throw new ApiError(404, "thread_not_found", "Thread not found");
  }

  if (thread.archivedAt !== null && !thread.archivePreservesEnvironment) {
    throw new ApiError(
      409,
      "archive_not_preserved",
      "This thread was archived without workspace preservation",
    );
  }
  const environment =
    thread.environmentId && getEnvironment(db, thread.environmentId);
  const host = environment ? getHost(db, environment.hostId) : null;
  if (
    !environment ||
    environment.projectId !== thread.projectId ||
    environment.status !== "ready" ||
    !environment.path ||
    environment.ownerThreadId !== null ||
    environment.createPending ||
    environment.teardownStatus !== null ||
    environment.retireAt !== null ||
    !host ||
    host.destroyedAt !== null ||
    host.phase !== "active" ||
    host.removeRetryAt !== null ||
    host.teardownStatus !== null
  ) {
    throw new ApiError(
      409,
      "archive_environment_unavailable",
      "The thread needs a ready workspace and a machine without pending retirement or teardown",
    );
  }

  if (action === "archive" && thread.archivedAt === null) {
    if (
      (thread.status !== "idle" && thread.status !== "error") ||
      hasThreadStartTurnRequest(db, threadId) ||
      getActivePendingInteractionForThread(db, threadId) ||
      listQueuedThreadMessageCountsByThreadIds(db, { threadIds: [threadId] })
        .length > 0 ||
      listActiveBackgroundTaskCountsByThreadIds(db, {
        threadIds: [threadId],
      }).some(
        (row) =>
          row.activeBackgroundAgentCount ||
          row.activeBackgroundCommandCount ||
          row.activeWorkflowCount,
      )
    ) {
      throw new ApiError(
        409,
        "archive_thread_busy",
        "Stop the thread and clear pending work before archiving",
      );
    }
    if (hasLiveArchiveDependents(db, thread)) {
      throw new ApiError(
        409,
        "archive_would_cascade",
        "Workspace-preserving archive requires a thread without live dependents",
      );
    }
  }

  return { thread, environmentId: environment.id };
}

export function previewThreadPreservingArchive(
  db: DbQueryConnection,
  threadId: string,
): ThreadPreservingArchiveResponse {
  return db.transaction((tx) => {
    const { thread, environmentId } = resolveArchiveTarget(
      tx,
      threadId,
      "archive",
    );
    return { threadId, environmentId, archivedAt: thread.archivedAt };
  });
}

export function changeThreadPreservingArchive(
  deps: Pick<AppDeps, "db" | "hub">,
  threadId: string,
  action: "archive" | "unarchive",
): ThreadPreservingArchiveResponse {
  const notifications = new NotificationBuffer();
  const result = deps.db.transaction(
    (tx) => {
      const { thread, environmentId } = resolveArchiveTarget(
        tx,
        threadId,
        action,
      );
      const alreadyApplied =
        (thread.archivedAt !== null) === (action === "archive");
      if (alreadyApplied) {
        return { archivedAt: thread.archivedAt, environmentId };
      }

      const changed =
        action === "archive"
          ? archiveThreadPreservingEnvironment(tx, notifications, threadId)
          : unarchiveThread(tx, notifications, threadId);
      if (!changed) {
        throw new ApiError(
          409,
          "invalid_request",
          "Lifecycle owner must be unarchived first",
        );
      }
      return { archivedAt: changed.archivedAt, environmentId };
    },
    { behavior: "immediate" },
  );

  notifications.flushInto(deps.hub);
  return { threadId, ...result };
}
