import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Needs a disposable Redis: REDIS_TEST_URL=redis://127.0.0.1:16399
const url = process.env.REDIS_TEST_URL;
vi.setConfig({ testTimeout: 30_000 });
vi.hoisted(() => {
  Object.assign(process.env, {
    BOT_TOKEN: "test", MONGODB_URI: "mongodb://127.0.0.1:1/unused", REDIS_URL: "redis://127.0.0.1:1", ADMIN_TELEGRAM_IDS: "1",
    GOPAY_MERCHANT_ID: "m", GOPAY_ACCESS_TOKEN: "t", QRIS_STATIC_PAYLOAD: "q", VPS_CREDENTIAL_SECRET: "test-secret-test-secret",
  });
});

const calls = vi.hoisted(() => ({ provision: [] as string[], claims: [] as string[], release: [] as (() => void)[] }));
vi.mock("../../src/cloud/provision.js", () => ({
  provisionServer: (id: string) => { calls.provision.push(id); return new Promise<void>((resolve) => { calls.release.push(resolve); }); },
}));
vi.mock("../../src/cloud/warranty.js", () => ({ runClaim: async (id: string) => { calls.claims.push(id); throw new Error("boom"); } }));
vi.mock("../../src/cloud/cleanup.js", () => ({ sweepCloud: async () => undefined }));

import type { Bot } from "grammy";
import { createCloudDeps } from "../../src/cloud/runtime.js";
import type { AdminContext } from "../../src/modules/admin/panel.js";
import { startCloudWorkers } from "../../src/workers/processors/cloud.js";
import { createQueues, createRedisConnection } from "../../src/workers/queues/index.js";

describe.skipIf(!url)("cloud queues on Redis", () => {
  let connections: ReturnType<typeof createRedisConnection>[];
  let queues: ReturnType<typeof createQueues>;
  let deps: ReturnType<typeof createCloudDeps>;
  let workers: ReturnType<typeof startCloudWorkers>;

  beforeAll(() => {
    connections = [createRedisConnection(url), createRedisConnection(url)];
    queues = createQueues(connections[0]!);
    deps = createCloudDeps({} as Bot<AdminContext>, queues);
    workers = startCloudWorkers(connections[1]!, deps);
  });
  afterAll(async () => {
    await Promise.all(workers.map((worker) => worker.close()));
    await Promise.all(Object.values(queues).map((queue) => queue.close()));
    for (const connection of connections) connection.disconnect();
  });

  it("runs a server once while it is in progress, and lets the sweep resume it afterwards", async () => {
    await Promise.all([deps.enqueueProvision("s1"), deps.enqueueProvision("s1")]);
    await vi.waitFor(() => expect(calls.provision).toEqual(["s1"]), 10_000);
    await deps.enqueueProvision("s1");
    expect(await queues["cloud-provision"].getWaitingCount()).toBe(0);
    calls.release.shift()!();
    await vi.waitFor(async () => expect(await queues["cloud-provision"].getActiveCount()).toBe(0), 10_000);
    await deps.enqueueProvision("s1");
    await vi.waitFor(() => expect(calls.provision).toEqual(["s1", "s1"]), 10_000);
    calls.release.shift()!();
  });

  it("can enqueue a claim again after it crashed", async () => {
    await deps.enqueueClaim("c1");
    await vi.waitFor(() => expect(calls.claims).toHaveLength(1), 10_000);
    await vi.waitFor(async () => expect(await queues["cloud-claim"].getActiveCount()).toBe(0), 10_000);
    await deps.enqueueClaim("c1");
    await vi.waitFor(() => expect(calls.claims).toHaveLength(2), 10_000);
  });
});
