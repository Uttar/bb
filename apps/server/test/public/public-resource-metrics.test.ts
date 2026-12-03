import { openSession } from "@bb/db";
import { describe, expect, it } from "vitest";
import { registerHostRpcResponder } from "../helpers/host-rpc.js";
import {
  seedEnvironment,
  seedHost,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "../helpers/seed.js";
import { startTestServer, withTestHarness } from "../helpers/test-app.js";

const hostId = "host_resource_metrics";
const path = "/api/v1/environments/";
const unavailable = { status: "unavailable" } as const;

describe("resource metrics access", () => {
  it("requires the signed-in owner and an explicitly allowed machine", async () => {
    const server = await startTestServer();
    try {
      const { deps, baseUrl, localAuthorization } = server;
      const { host } = seedHostSession(deps, { id: hostId });
      const { project } = seedProjectWithSource(deps, { hostId });
      const environment = seedEnvironment(deps, {
        hostId,
        projectId: project.id,
      });
      const url = baseUrl + path + environment.id + "/host-metrics";
      expect((await fetch(url)).status).toBe(403);
      expect(
        (await fetch(url, { headers: { authorization: localAuthorization } }))
          .status,
      ).toBe(403);
      deps.config.resourceMetricsHostIds = new Set([host.id]);
      expect((await fetch(url)).status).toBe(403);
      const discovery = await fetch(
        baseUrl + "/api/v1/system/resource-metrics",
        {
          headers: { authorization: localAuthorization },
        },
      );
      expect(await discovery.json()).toEqual({
        version: 1,
        daemonProtocolVersion: 290,
      });
    } finally {
      await server.close();
    }
  });

  it("only sends metrics commands to the matching enrolled session and visible thread", async () => {
    await withTestHarness(
      { resourceMetricsHostIds: new Set([hostId]) },
      async (harness) => {
        const { deps, app, hub } = harness;
        const host = seedHost(deps, { id: hostId });
        const { project } = seedProjectWithSource(deps, { hostId });
        const environment = seedEnvironment(deps, {
          hostId,
          projectId: project.id,
        });
        const thread = seedThread(deps, {
          environmentId: environment.id,
          projectId: project.id,
        });
        const hostPath = path + environment.id + "/host-metrics";
        const threadPath = "/api/v1/threads/" + thread.id + "/runtime-metrics";
        expect(await (await app.request(hostPath)).json()).toEqual(unavailable);

        const session = openSession(deps.db, {
          hostId: host.id,
          instanceId: "old-daemon",
          hostName: "Metrics fixture",
          dataDir: "/tmp/unused",
          protocolVersion: 287,
          heartbeatIntervalMs: 5_000,
          leaseTimeoutMs: 30_000,
        });
        const old = registerHostRpcResponder(harness, {
          hostId,
          sessionId: session.id,
          handle: () => ({ ok: true, result: unavailable }),
        });
        expect(await (await app.request(threadPath)).json()).toEqual(
          unavailable,
        );
        expect(old.requests).toHaveLength(0);
        hub.unregisterDaemon(session.id);

        const current = openSession(deps.db, {
          hostId,
          instanceId: "current-daemon",
          hostName: "Metrics fixture",
          dataDir: "/tmp/unused",
          protocolVersion: 290,
          heartbeatIntervalMs: 5_000,
          leaseTimeoutMs: 30_000,
        });
        const sample = {
          status: "available" as const,
          coverage: "live-tree" as const,
          sampledAt: new Date().toISOString(),
          windowMs: 200,
          cpuTimeMs: 30,
          rssBytes: 1200,
          processCount: 1,
        };
        const responder = registerHostRpcResponder(harness, {
          hostId,
          sessionId: current.id,
          handle: () => ({ ok: true, result: sample }),
        });
        const hidden = seedThread(deps, {
          environmentId: environment.id,
          projectId: project.id,
          visibility: "hidden",
        });
        expect(
          (
            await app.request(
              "/api/v1/threads/" + hidden.id + "/runtime-metrics",
            )
          ).status,
        ).toBe(404);
        expect(responder.requests).toHaveLength(0);
        const response = await app.request(threadPath);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual(sample);
        expect(responder.requests[0]?.command).toEqual({
          type: "thread.runtime_metrics",
          environmentId: environment.id,
          threadId: thread.id,
        });
      },
    );
  });
});
