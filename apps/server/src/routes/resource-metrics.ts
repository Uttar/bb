import { randomUUID } from "node:crypto";
import { getEnvironment, getHost, getSessionById } from "@bb/db";
import {
  HOST_DAEMON_PROTOCOL_VERSION,
  resourceMetricsUnavailable,
  type HostDaemonRpcCommand,
} from "@bb/host-daemon-contract";
import {
  hostMetricsSchema,
  publicApiRoutes,
  resourceMetricsVersionSchema,
  runtimeMetricsSchema,
  typedRoutes,
  type PublicApiSchema,
} from "@bb/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import {
  getRequestAccess,
  type RequestAccessReader,
} from "../request-access.js";
import {
  requireEnvironment,
  requirePublicProject,
  requirePublicThread,
} from "../services/lib/entity-lookup.js";
import type { AppDeps } from "../types.js";

type MetricsCommand = Extract<
  HostDaemonRpcCommand,
  {
    type: "environment.host_metrics" | "thread.runtime_metrics";
  }
>;

function requireOwner(context: RequestAccessReader) {
  const access = getRequestAccess(context);
  if (
    access.kind !== "owner" ||
    access.via === "open" ||
    access.via === "plugin"
  ) {
    throw new ApiError(
      403,
      "forbidden",
      "Resource metrics require owner access",
    );
  }
}

export function registerResourceMetricsRoutes(app: Hono, deps: AppDeps): void {
  const { get } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });
  const pending = new Map<string, number>();
  const hostAllowed = (hostId: string) => {
    if (!deps.config.resourceMetricsHostIds?.has(hostId)) {
      throw new ApiError(
        403,
        "forbidden",
        "Resource metrics are disabled for this machine",
      );
    }
  };

  async function measure(hostId: string, command: MetricsCommand) {
    const host = getHost(deps.db, hostId);
    if (!host || host.phase !== "active" || host.destroyedAt !== null)
      return null;
    const sessionId = deps.hub.getDaemonSessionIdForHost(hostId);
    if (!sessionId) return null;
    const session = getSessionById(deps.db, { sessionId });
    if (
      session?.status !== "active" ||
      session.protocolVersion !== HOST_DAEMON_PROTOCOL_VERSION
    )
      return null;
    const active = pending.get(hostId) ?? 0;
    if (active >= 8) return null;
    pending.set(hostId, active + 1);
    try {
      const response = await deps.hub.requestHostOnlineRpc({
        hostId,
        message: { type: "host-rpc.request", requestId: randomUUID(), command },
        timeoutMs: 1800,
      });
      if (
        deps.hub.getDaemonSessionIdForHost(hostId) !== sessionId ||
        !response.ok ||
        response.commandType !== command.type
      )
        return null;
      const currentHost = getHost(deps.db, hostId);
      return currentHost?.phase === "active" && currentHost.destroyedAt === null
        ? response.result
        : null;
    } catch {
      return null;
    } finally {
      const remaining = (pending.get(hostId) ?? 1) - 1;
      if (remaining === 0) pending.delete(hostId);
      else pending.set(hostId, remaining);
    }
  }

  get(publicApiRoutes.system.resourceMetricsVersion, (context) => {
    requireOwner(context);
    return context.json(
      resourceMetricsVersionSchema.parse({
        version: 1,
        daemonProtocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
      }),
    );
  });

  get(publicApiRoutes.environments.hostMetrics, async (context) => {
    requireOwner(context);
    context.header("Cache-Control", "no-store");
    const environment = requireEnvironment(deps.db, context.req.param("id"));
    requirePublicProject(deps.db, environment.projectId);
    hostAllowed(environment.hostId);
    if (environment.status !== "ready" || !environment.path)
      return context.json(resourceMetricsUnavailable);
    const result = await measure(environment.hostId, {
      type: "environment.host_metrics",
      workspacePath: environment.path,
    });
    requirePublicProject(deps.db, environment.projectId);
    const current = getEnvironment(deps.db, environment.id);
    if (
      current?.status !== "ready" ||
      current.hostId !== environment.hostId ||
      current.path !== environment.path ||
      current.projectId !== environment.projectId
    ) {
      return context.json(resourceMetricsUnavailable);
    }
    const parsed = hostMetricsSchema.safeParse(result);
    return context.json(
      parsed.success ? parsed.data : resourceMetricsUnavailable,
    );
  });

  get(publicApiRoutes.threads.runtimeMetrics, async (context) => {
    requireOwner(context);
    context.header("Cache-Control", "no-store");
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (thread.visibility !== "visible")
      throw new ApiError(404, "thread_not_found", "Thread not found");
    const environment =
      thread.environmentId && getEnvironment(deps.db, thread.environmentId);
    if (!environment || environment.projectId !== thread.projectId)
      return context.json(resourceMetricsUnavailable);
    hostAllowed(environment.hostId);
    if (environment.status !== "ready" || thread.archivedAt !== null)
      return context.json(resourceMetricsUnavailable);
    const result = await measure(environment.hostId, {
      type: "thread.runtime_metrics",
      environmentId: environment.id,
      threadId: thread.id,
    });
    const current = requirePublicThread(deps.db, thread.id);
    const currentEnvironment = getEnvironment(deps.db, environment.id);
    if (
      current.visibility !== "visible" ||
      current.archivedAt !== null ||
      current.environmentId !== environment.id ||
      current.projectId !== thread.projectId ||
      currentEnvironment?.status !== "ready" ||
      currentEnvironment.hostId !== environment.hostId
    )
      return context.json(resourceMetricsUnavailable);
    const parsed = runtimeMetricsSchema.safeParse(result);
    return context.json(
      parsed.success ? parsed.data : resourceMetricsUnavailable,
    );
  });
}
