import {
  getEnvironment,
  getEnvironmentAssignmentHandoff,
  getQueuedThreadStartMessage,
  getThread,
  type DbQueryConnection,
} from "@bb/db";
import { permissionModeRank, type PermissionMode } from "@bb/domain";
import type { AppDeps } from "../../types.js";
import { clampPermissionModeToHost } from "../hosts/permission-ceiling.js";
import { ApiError } from "../../errors.js";

function liveReservation(db: DbQueryConnection, environmentId: string) {
  const reservation = getEnvironmentAssignmentHandoff(db, environmentId);
  if (!reservation) return null;
  const successor = getThread(db, reservation.successorThreadId);
  if (
    successor === null ||
    successor.status === "idle" ||
    successor.status === "error"
  )
    return null;
  if (
    successor.status === "pending" &&
    (successor.deletedAt !== null ||
      successor.archivedAt !== null ||
      getQueuedThreadStartMessage(db, successor.id) === null)
  )
    return null;
  return reservation;
}

export function assertEnvironmentHandoffAvailable(
  db: DbQueryConnection,
  environmentId: string | null,
  threadId: string | null,
): void {
  if (environmentId === null) return;
  const reservation = liveReservation(db, environmentId);
  if (reservation && reservation.successorThreadId !== threadId) {
    throw new ApiError(
      409,
      "handoff_environment_busy",
      "The environment has an assignment handoff in progress",
      true,
    );
  }
}

export function assertHandoffFirstMessage(
  db: DbQueryConnection,
  thread: { id: string; environmentId: string | null },
  claimed: readonly { id: string }[] | null,
): void {
  if (
    thread.environmentId === null ||
    getEnvironmentAssignmentHandoff(db, thread.environmentId)
      ?.successorThreadId !== thread.id
  )
    return;
  const seed = getQueuedThreadStartMessage(db, thread.id);
  if (seed !== null && claimed?.[0]?.id !== seed.id) {
    throw new ApiError(
      409,
      "handoff_start_pending",
      "The assignment's first message must run first",
      true,
    );
  }
}

export function constrainHandoffStartPermission(
  deps: Pick<AppDeps, "db" | "providerRegistry">,
  input: {
    environmentId: string;
    threadId: string;
    providerId: string;
    permissionMode: PermissionMode;
  },
): PermissionMode {
  const reservation = liveReservation(deps.db, input.environmentId);
  if (!reservation || reservation.successorThreadId !== input.threadId)
    return input.permissionMode;
  return clampPermissionModeToHost(deps, {
    hostId: getEnvironment(deps.db, input.environmentId)?.hostId ?? null,
    providerId: input.providerId,
    permissionMode:
      permissionModeRank(input.permissionMode) >
      permissionModeRank(reservation.permissionMode)
        ? reservation.permissionMode
        : input.permissionMode,
  });
}
