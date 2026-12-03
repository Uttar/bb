import { createHash } from "node:crypto";
import {
  afterCommit,
  createQueuedThreadMessageInTransaction,
  createThreadInTransaction,
  getActivePendingInteractionForThread,
  getActiveStoredTurnId,
  getEnvironment,
  getEnvironmentAssignmentHandoff,
  getHost,
  getLastStoredTurnRequestEvent,
  getProject,
  getQueuedThreadStartMessage,
  getThread,
  getThreadAssignmentHandoff,
  getThreadAssignmentHandoffBySuccessor,
  hasStoredManualStopInterruptionAfterSequence,
  insertThreadAssignmentHandoff,
  isThreadQueueAutoSendPaused,
  listActiveBackgroundTaskCountsByThreadIds,
  listEnvironmentHandoffCandidates,
  listQueuedThreadMessageCountsByThreadIds,
  readThreadRunState,
  releaseThreadAssignmentHandoff,
  type DbQueryConnection,
} from "@bb/db";
import type { JsonValue, Thread } from "@bb/domain";
import type {
  ThreadAssignmentHandoffReceipt,
  ThreadAssignmentHandoffRequest,
} from "@bb/server-contract";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { emitPluginThreadCreated } from "../plugins/plugin-thread-events.js";
import type { PendingThreadStartContext } from "./dispatch-attempt.js";
import { requestQueuedMessageDispatch } from "./queued-message-dispatch.js";
import { assertEnvironmentHandoffAvailable } from "./thread-handoff-admission.js";
import { getLastExecutionOptions } from "./thread-events.js";
import { resolveExistingThreadPermissionMode } from "./thread-execution-plan.js";

function canonicalJson(value: JsonValue): JsonValue {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalJson);
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalJson(value[key]!)]),
  );
}

function notFound(): never {
  throw new ApiError(404, "handoff_not_found", "Assignment source not found");
}

function requireSource(
  deps: AppDeps,
  input: ThreadAssignmentHandoffRequest,
  pluginId: string | null,
) {
  const source = getThread(deps.db, input.sourceThreadId);
  const project = getProject(deps.db, input.projectId);
  const environment = getEnvironment(deps.db, input.environmentId);
  if (
    !source ||
    source.deletedAt !== null ||
    source.projectId !== input.projectId ||
    source.environmentId !== input.environmentId ||
    !project ||
    project.deletedAt !== null ||
    !environment ||
    environment.projectId !== input.projectId ||
    (pluginId !== null && source.originPluginId !== pluginId) ||
    (source.visibility !== "visible" && pluginId === null)
  ) {
    notFound();
  }
  return { source, environment };
}

function isRunning(db: DbQueryConnection, thread: Thread): boolean {
  if (
    thread.status === "pending" &&
    (thread.archivedAt !== null || thread.deletedAt !== null)
  )
    return false;
  const abandonedPendingHandoff =
    thread.status === "pending" &&
    getThreadAssignmentHandoffBySuccessor(db, thread.id) !== null &&
    getQueuedThreadStartMessage(db, thread.id) === null;
  const state = readThreadRunState(db, thread.id);
  return (
    (thread.status !== "idle" &&
      thread.status !== "error" &&
      !abandonedPendingHandoff) ||
    getActiveStoredTurnId(db, thread.id) !== null ||
    state.requests.length > 0 ||
    (state.stop !== null &&
      (state.stop.ackedAt === null || state.stop.sentAt !== null)) ||
    state.heldCompletion !== null
  );
}

export function handoffThreadAssignment(
  deps: AppDeps,
  input: ThreadAssignmentHandoffRequest,
  pluginId: string | null,
): ThreadAssignmentHandoffReceipt {
  const { requestId, ...intent } = input;
  const requestHash = createHash("sha256")
    .update(JSON.stringify(canonicalJson(intent)))
    .digest("hex");
  const receipt = deps.db.transaction(
    (tx) => {
      const { source, environment } = requireSource(deps, input, pluginId);
      const previous = getThreadAssignmentHandoff(tx, source.id);
      if (previous !== null) {
        if (previous.requestId !== requestId) {
          throw new ApiError(
            409,
            "handoff_already_transferred",
            "The source thread already has a successor",
          );
        }
        if (previous.requestHash !== requestHash) {
          throw new ApiError(
            409,
            "handoff_request_mismatch",
            "The request ID already refers to a different handoff",
          );
        }
        return {
          sourceThreadId: previous.sourceThreadId,
          successorThreadId: previous.successorThreadId,
          projectId: previous.projectId,
          environmentId: previous.environmentId,
        };
      }

      if (
        source.archivedAt !== null ||
        isRunning(tx, source) ||
        !isThreadQueueAutoSendPaused(tx, source.id) ||
        !hasStoredManualStopInterruptionAfterSequence(tx, {
          threadId: source.id,
          afterSequence:
            getLastStoredTurnRequestEvent(tx, source.id)?.sequence ?? 0,
        }) ||
        listQueuedThreadMessageCountsByThreadIds(tx, { threadIds: [source.id] })
          .length > 0 ||
        getActivePendingInteractionForThread(tx, source.id)
      ) {
        throw new ApiError(
          409,
          "handoff_source_not_stopped",
          "The source thread must be stopped with an empty queue and no open interactions",
          true,
        );
      }
      const host = getHost(tx, environment.hostId);
      if (
        environment.status !== "ready" ||
        environment.teardownStatus !== null ||
        (environment.heldBy !== null && environment.heldBy !== "user") ||
        !environment.path ||
        !host ||
        host.destroyedAt !== null ||
        host.phase === "destroyed" ||
        host.phase === "removing"
      ) {
        throw new ApiError(
          409,
          "handoff_environment_unavailable",
          "The source environment is unavailable",
          true,
        );
      }
      assertEnvironmentHandoffAvailable(tx, environment.id, null);
      const candidates = listEnvironmentHandoffCandidates(tx, environment.id);
      if (
        candidates.some(
          (thread) =>
            thread.id !== source.id &&
            (isRunning(tx, thread) ||
              (thread.archivedAt === null &&
                thread.deletedAt === null &&
                getActivePendingInteractionForThread(tx, thread.id))),
        ) ||
        listQueuedThreadMessageCountsByThreadIds(tx, {
          threadIds: candidates
            .filter(
              (thread) =>
                thread.id !== source.id &&
                thread.archivedAt === null &&
                thread.deletedAt === null,
            )
            .map((thread) => thread.id),
        }).length > 0 ||
        listActiveBackgroundTaskCountsByThreadIds(tx, {
          threadIds: candidates.map((thread) => thread.id),
        }).some(
          (row) =>
            row.activeBackgroundAgentCount ||
            row.activeBackgroundCommandCount ||
            row.activeWorkflowCount,
        )
      ) {
        throw new ApiError(
          409,
          "handoff_environment_busy",
          "The environment has other work in progress",
          true,
        );
      }

      const parent =
        source.parentThreadId === null
          ? null
          : getThread(tx, source.parentThreadId);
      if (
        source.parentThreadId !== null &&
        (parent === null ||
          parent.deletedAt !== null ||
          parent.archivedAt !== null ||
          (pluginId !== null && parent.originPluginId !== pluginId) ||
          getProject(deps.db, parent.projectId)?.deletedAt !== null)
      ) {
        notFound();
      }
      if (input.pluginMetadata !== undefined && pluginId === null) {
        throw new ApiError(
          400,
          "invalid_request",
          "Plugin metadata requires an authenticated plugin",
        );
      }
      const lastExecution = getLastExecutionOptions(deps, source.id);
      if (
        lastExecution === null ||
        lastExecution.permissionMode === "readonly"
      ) {
        throw new ApiError(
          409,
          "handoff_execution_unavailable",
          "The source has no recorded execution profile",
        );
      }
      const permissionMode = resolveExistingThreadPermissionMode(
        deps,
        source.id,
      );
      const startup: PendingThreadStartContext = {
        environmentIntent: { type: "reuse", environmentId: environment.id },
        fork: null,
        startedOnBehalfOf: null,
        titleProvided: true,
      };
      const successor = createThreadInTransaction(tx, deps.hub, {
        projectId: source.projectId,
        environmentId: environment.id,
        providerId: source.providerId,
        sourceThreadId: source.id,
        parentThreadId: source.parentThreadId,
        parentNotifications: source.parentNotifications,
        visibility: source.visibility,
        sectionId: source.sectionId,
        title: input.title ?? source.title ?? "Assignment handoff",
        originPluginId: source.originPluginId,
        pluginMetadata:
          pluginId && input.pluginMetadata
            ? { pluginId, metadata: input.pluginMetadata }
            : null,
        status: "pending",
        startupContext: JSON.stringify({ kind: "pending", ...startup }),
      });
      const stale = getEnvironmentAssignmentHandoff(tx, environment.id);
      if (stale) releaseThreadAssignmentHandoff(tx, stale.successorThreadId);
      const result = {
        projectId: source.projectId,
        sourceThreadId: source.id,
        environmentId: environment.id,
        successorThreadId: successor.id,
      };
      insertThreadAssignmentHandoff(tx, {
        ...result,
        requestId,
        requestHash,
        permissionMode,
        createdAt: Date.now(),
      });
      createQueuedThreadMessageInTransaction(tx, {
        threadId: successor.id,
        content: [{ type: "text", text: input.prompt, mentions: [] }],
        model: lastExecution.model,
        reasoningLevel: lastExecution.reasoningLevel,
        serviceTier: lastExecution.serviceTier,
        permissionMode,
        origin: source.originPluginId === null ? "cli" : "plugin",
        originPluginId: source.originPluginId,
        waitingOn: null,
        sendAt: null,
        payload: { kind: "inline" },
        systemNotice: null,
      });
      afterCommit(tx, () => emitPluginThreadCreated(successor));
      return result;
    },
    { behavior: "immediate" },
  );

  requestQueuedMessageDispatch(deps, {
    kind: "thread-ready",
    threadId: receipt.successorThreadId,
  });
  return receipt;
}
