import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  getEnvironment,
  getThread,
  machineHasLiveThreads,
  setEnvironmentColumns,
} from "@bb/db";
import { createBbSdk } from "@bb/sdk/core";
import { createHttpTransport } from "@bb/sdk/node";
import { describe, expect, it } from "vitest";
import { sweepProviderEnvironment } from "../../src/services/environments/environment-engine.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "../../src/services/environments/environment-provider-ids.js";
import { setPluginEnvironmentProviderBridge } from "../../src/services/plugins/plugin-environment-provider-registry.js";
import { invokePluginInline } from "../../src/services/plugins/plugin-hook-registry.js";
import { defaultEnvironmentProviderRecords } from "../helpers/environment-provider.js";
import {
  seedEnvironment,
  seedHost,
  seedProjectWithSource,
  seedThread,
  seedTurnStarted,
} from "../helpers/seed.js";
import {
  startTestServer,
  withTestHarness,
  type TestAppHarness,
} from "../helpers/test-app.js";

function configureRetirementPolicy() {
  const [checkout] = defaultEnvironmentProviderRecords();
  if (!checkout || checkout.provider.apiVersion !== 1)
    throw new Error("Missing checkout fixture");
  const record = {
    pluginId: "environment-git-worktree",
    provider: {
      ...checkout.provider,
      id: DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree,
      policy: { ...checkout.provider.policy, retireGraceMs: 3_600_000 },
    },
  };
  setPluginEnvironmentProviderBridge({
    listEnvironmentProviders: () => [record],
    getEnvironmentProvider: (id) =>
      id === record.provider.id ? record : undefined,
    invokeProvider: (_pluginId, _label, run) => invokePluginInline(run),
    decisionTimeoutMs: 10_000,
  });
}

function fixture({ deps }: TestAppHarness, workspacePath?: string) {
  const host = seedHost(deps);
  const { project } = seedProjectWithSource(deps, { hostId: host.id });
  const environment = seedEnvironment(deps, {
    hostId: host.id,
    projectId: project.id,
    environmentProviderId: DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree,
    environmentProviderPluginId: "environment-git-worktree",
    providerOwnsPath: true,
    path: workspacePath,
  });
  const thread = seedThread(deps, {
    projectId: project.id,
    environmentId: environment.id,
  });
  const path = `/api/v1/threads/${thread.id}`;
  return { host, project, thread, environment, path };
}

describe("archive with workspace preservation", () => {
  it("preserves the last thread's environment during concurrent retries and restores it using the legacy client", async () => {
    await withTestHarness(async (harness) => {
      const { deps, db, app } = harness;
      configureRetirementPolicy();
      const workspace = join(harness.config.dataDir, "synthetic-worktree");
      await mkdir(workspace);
      const unsavedFile = join(workspace, "unsaved.txt");
      await writeFile(unsavedFile, "Uncommitted work");
      const { host, environment, thread, path } = fixture(harness, workspace);
      seedTurnStarted(deps, {
        threadId: thread.id,
        turnId: "turn_before_archive",
        environmentId: environment.id,
      });
      const preview = await app.request(
        path + "/archive-preserving-environment",
      );
      expect(preview.status).toBe(200);
      expect(await preview.json()).toEqual({
        threadId: thread.id,
        environmentId: environment.id,
        archivedAt: null,
      });
      expect(getThread(db, thread.id)?.archivedAt).toBeNull();

      const archive = () =>
        app.request(path + "/archive-preserving-environment", {
          method: "POST",
        });
      const replies = await Promise.all([archive(), archive()]);
      expect(replies.map((reply) => reply.status)).toEqual([200, 200]);
      const receipts = await Promise.all(replies.map((reply) => reply.json()));
      expect(receipts[0]).toEqual({
        threadId: thread.id,
        environmentId: environment.id,
        archivedAt: expect.any(Number),
      });
      expect(receipts[1]).toEqual(receipts[0]);

      await sweepProviderEnvironment(deps, environment.id);
      expect(getEnvironment(db, environment.id)).toMatchObject({
        status: "ready",
        retireAt: null,
        teardownStatus: null,
        teardownAttempt: 0,
        path: environment.path,
      });
      expect(machineHasLiveThreads(db, host.id)).toBe(true);
      expect(await (await app.request(path)).json()).toMatchObject({
        archivePreservesEnvironment: true,
        environmentId: environment.id,
      });
      const oldArchive = await app.request(path + "/archive-all", {
        method: "POST",
      });
      expect(await oldArchive.json()).toEqual({
        ok: true,
        archivedThreadIds: [],
      });
      expect(await (await archive()).json()).toEqual(receipts[0]);

      expect(
        (await app.request(path + "/unarchive", { method: "POST" })).status,
      ).toBe(200);
      expect(
        (
          await app.request(path + "/unarchive-preserving-environment", {
            method: "POST",
          })
        ).status,
      ).toBe(200);
      expect(getThread(db, thread.id)).toMatchObject({
        archivedAt: null,
        environmentId: environment.id,
      });
      const history = await app.request(path + "/events");
      expect(history.status).toBe(200);
      expect(JSON.stringify(await history.json())).toContain(
        "turn_before_archive",
      );

      const [legacy, refusedPreservation] = await Promise.all([
        app.request(path + "/archive-all", { method: "POST" }),
        archive(),
      ]);
      expect(refusedPreservation.status).toBe(409);
      expect(await legacy.json()).toEqual({
        ok: true,
        archivedThreadIds: [thread.id],
      });
      expect(machineHasLiveThreads(db, host.id)).toBe(false);
      await sweepProviderEnvironment(deps, environment.id);
      expect(getEnvironment(db, environment.id)).toMatchObject({
        retireAt: expect.any(Number),
        teardownStatus: null,
        teardownAttempt: 0,
      });
      expect((await archive()).status).toBe(409);
      expect(
        (
          await app.request(path + "/unarchive-preserving-environment", {
            method: "POST",
          })
        ).status,
      ).toBe(409);
      expect(
        (await app.request(path + "/unarchive", { method: "POST" })).status,
      ).toBe(200);
      expect(getEnvironment(db, environment.id)?.retireAt).toBeNull();
      expect(await readFile(unsavedFile, "utf8")).toBe("Uncommitted work");
    });
  });

  it("rechecks the preview when a child arrives or retirement is already pending", async () => {
    await withTestHarness(async (harness) => {
      const { app, db, deps } = harness;
      const { thread, project, path } = fixture(harness);
      const url = path + "/archive-preserving-environment";
      expect((await app.request(url)).status).toBe(200);
      const child = seedThread(deps, {
        projectId: project.id,
        lifecycleOwnerThreadId: thread.id,
      });
      const cascade = await app.request(url, { method: "POST" });
      expect(cascade.status).toBe(409);
      expect(await cascade.json()).toMatchObject({
        code: "archive_would_cascade",
      });
      expect(getThread(db, child.id)?.archivedAt).toBeNull();

      const other = fixture(harness);
      setEnvironmentColumns(db, other.environment.id, {
        retireAt: Date.now() + 60_000,
      });
      const retiring = await app.request(
        other.path + "/archive-preserving-environment",
        { method: "POST" },
      );
      expect(retiring.status).toBe(409);
      expect(await retiring.json()).toMatchObject({
        code: "archive_environment_unavailable",
      });
      expect(getThread(db, other.thread.id)?.archivedAt).toBeNull();
      setEnvironmentColumns(db, other.environment.id, {
        retireAt: null,
        createPending: true,
      });
      const preparing = await app.request(
        other.path + "/archive-preserving-environment",
        { method: "POST" },
      );
      expect(await preparing.json()).toMatchObject({
        code: "archive_environment_unavailable",
      });
      expect(getThread(db, thread.id)?.archivedAt).toBeNull();
    });
  });

  it("requires signed-in owner access for preview, archive and restore", async () => {
    const server = await startTestServer();
    try {
      const { thread, environment, path } = fixture(server);
      for (const [suffix, method] of [
        ["/archive-preserving-environment", "GET"],
        ["/archive-preserving-environment", "POST"],
        ["/unarchive-preserving-environment", "POST"],
      ]) {
        expect(
          (await fetch(server.baseUrl + path + suffix, { method })).status,
        ).toBe(403);
      }

      const sdk = createBbSdk({
        transport: createHttpTransport({
          baseUrl: server.baseUrl,
          runtime: "node",
          fetch: (input, init) => {
            const request = new Request(input, init);
            request.headers.set("authorization", server.localAuthorization);
            return fetch(request);
          },
        }),
      });
      const target = { threadId: thread.id };
      const live = {
        ...target,
        environmentId: environment.id,
        archivedAt: null,
      };
      expect(
        await sdk.threads.experimental_previewPreservingArchive(target),
      ).toEqual(live);
      expect(
        await sdk.threads.experimental_archivePreservingEnvironment(target),
      ).toEqual({
        ...live,
        archivedAt: expect.any(Number),
      });
      expect(
        await sdk.threads.experimental_unarchivePreservingEnvironment(target),
      ).toEqual(live);
    } finally {
      await server.close();
    }
  });
});
