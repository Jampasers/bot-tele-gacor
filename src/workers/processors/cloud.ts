import type { Queue, Worker } from "bullmq";
import type { Redis } from "ioredis";
import { sweepCloud } from "../../cloud/cleanup.js";
import type { CloudDeps } from "../../cloud/deps.js";
import { monitorAccounts, sampleTraffic } from "../../cloud/monitor.js";
import { provisionServer } from "../../cloud/provision.js";
import { runClaim } from "../../cloud/warranty.js";
import { logger } from "../../shared/logger.js";
import { createWorker, type QueuePayload } from "../queues/index.js";

const HOUR = 60 * 60_000;

export async function scheduleCloudTasks(queue: Queue<QueuePayload>): Promise<void> {
  await queue.add("cloud-sweep", { task: "cloud-sweep" }, { repeat: { every: 60_000 }, jobId: "cloud-sweep", attempts: 1 });
  await queue.add("cloud-monitor", { task: "cloud-monitor" }, { repeat: { every: 15 * 60_000 }, jobId: "cloud-monitor", attempts: 1 });
}

/** BullMQ can hand a stalled job to a second run while the first is still going; that must not install or check twice. */
const running = new Set<string>();
async function exclusive(id: string, work: () => Promise<void>): Promise<void> {
  if (running.has(id)) return;
  running.add(id);
  try { await work(); } finally { running.delete(id); }
}

/** Separate queues: a one-hour Windows install must not delay deletions or warranty checks. */
export function startCloudWorkers(connection: Redis, deps: CloudDeps): Worker<QueuePayload>[] {
  const workers = [
    createWorker<QueuePayload>({ name: "cloud-provision", connection, concurrency: 2, timeoutMs: 6 * HOUR, processor: async (payload) => {
      if ("cloudServerId" in payload) await exclusive(payload.cloudServerId, () => provisionServer(payload.cloudServerId, deps));
    } }),
    createWorker<QueuePayload>({ name: "cloud-claim", connection, concurrency: 3, timeoutMs: HOUR, processor: async (payload) => {
      if ("cloudClaimId" in payload) await exclusive(payload.cloudClaimId, () => runClaim(payload.cloudClaimId, deps));
    } }),
    createWorker<QueuePayload>({ name: "cloud-ops", connection, concurrency: 2, timeoutMs: HOUR, processor: async (payload) => {
      if (!("task" in payload)) return;
      if (payload.task === "cloud-sweep") await sweepCloud(deps);
      if (payload.task === "cloud-monitor") {
        await monitorAccounts(deps);
        await sampleTraffic(deps);
      }
    } }),
  ];
  // Failed jobs are removed from Redis so the sweep can resume them; without this the reason would be lost.
  for (const worker of workers) {
    worker.on("failed", (job, error) => logger.error({ err: error, queue: worker.name, jobId: job?.id }, "Cloud job failed"));
    worker.on("error", (error) => logger.error({ err: error, queue: worker.name }, "Cloud worker error"));
  }
  return workers;
}
