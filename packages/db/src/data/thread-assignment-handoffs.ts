import { and, eq, isNull, or } from "drizzle-orm";
import type { DbQueryConnection, DbTransaction } from "../connection.js";
import { threadAssignmentHandoffs, threads } from "../schema.js";

export function getThreadAssignmentHandoff(db: DbQueryConnection, sourceThreadId: string) {
  return db.select().from(threadAssignmentHandoffs)
    .where(eq(threadAssignmentHandoffs.sourceThreadId, sourceThreadId))
    .get() ?? null;
}

export function getThreadAssignmentHandoffBySuccessor(db: DbQueryConnection, successorThreadId: string) {
  return db.select().from(threadAssignmentHandoffs)
    .where(eq(threadAssignmentHandoffs.successorThreadId, successorThreadId))
    .get() ?? null;
}

export function getEnvironmentAssignmentHandoff(db: DbQueryConnection, environmentId: string) {
  return db.select().from(threadAssignmentHandoffs)
    .where(and(
      eq(threadAssignmentHandoffs.environmentId, environmentId),
      isNull(threadAssignmentHandoffs.releasedAt),
    ))
    .get() ?? null;
}

export function insertThreadAssignmentHandoff(
  db: DbTransaction,
  handoff: Omit<typeof threadAssignmentHandoffs.$inferInsert, "releasedAt">,
): void {
  db.insert(threadAssignmentHandoffs).values(handoff).run();
}

export function releaseThreadAssignmentHandoff(db: DbTransaction, successorThreadId: string): void {
  db.update(threadAssignmentHandoffs)
    .set({ releasedAt: Date.now() })
    .where(and(
      eq(threadAssignmentHandoffs.successorThreadId, successorThreadId),
      isNull(threadAssignmentHandoffs.releasedAt),
    )).run();
}

export function listEnvironmentHandoffCandidates(db: DbQueryConnection, environmentId: string) {
  return db.select().from(threads)
    .where(and(
      eq(threads.environmentId, environmentId),
      or(isNull(threads.deletedAt), isNull(threads.storageDeletedAt)),
    )).all();
}
