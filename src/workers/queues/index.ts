import { Queue, Worker, type JobsOptions } from "bullmq";
import { Redis } from "ioredis";
import { loadConfig } from "../../config/env.js";

export const queueNames = ["payment-verification", "order-fulfillment", "order-recovery", "notification", "vps-install", "cloud-provision", "cloud-claim", "cloud-ops"] as const;
export type QueueName = (typeof queueNames)[number];
export type QueuePayload = { orderId: string } | { paymentId: string } | { telegramId: string; text: string } | { task: "poll" | "recover" | "cloud-sweep" | "cloud-monitor" } | { vpsInstallOrderId: string } | { cloudServerId: string } | { cloudClaimId: string };

export function createRedisConnection(url = loadConfig().REDIS_URL): Redis {
  return new Redis(url, { maxRetriesPerRequest: null, enableReadyCheck: true });
}

export function createQueueConnection(url = loadConfig().REDIS_URL): Redis {
  return new Redis(url, { maxRetriesPerRequest: 1, enableReadyCheck: true, enableOfflineQueue: false });
}

export function createQueues(connection: Redis): Record<QueueName, Queue<QueuePayload>> {
  const baseOptions: JobsOptions = {
    backoff: { type: "exponential", delay: 1000 },
    removeOnComplete: 1000,
    removeOnFail: false,
  };
  return Object.fromEntries(
    queueNames.map((name) => {
      const options: JobsOptions = name === "vps-install"
        ? { ...baseOptions, attempts: 1 }
        : { ...baseOptions, attempts: 6 };
      return [name, new Queue<QueuePayload>(name, { connection, defaultJobOptions: options })];
    }),
  ) as Record<QueueName, Queue<QueuePayload>>;
}

export function createWorker<T extends QueuePayload>(input: {
  name: QueueName;
  connection: Redis;
  processor: (payload: T) => Promise<void>;
  concurrency?: number;
  timeoutMs?: number;
}): Worker<T> {
  return new Worker<T>(input.name, async (job) => {
    await Promise.race([
      input.processor(job.data),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Job timed out")), input.timeoutMs ?? 60_000)),
    ]);
  }, { connection: input.connection, concurrency: input.concurrency ?? 5, limiter: { max: 20, duration: 1000 } });
}
