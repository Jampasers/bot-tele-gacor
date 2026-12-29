import { createServer, type Server } from "node:http";
import type { Worker } from "bullmq";
import mongoose from "mongoose";
import { loadConfig } from "./config/env.js";
import { telegramBot, redis, queueRedis, queues, gateway, cloudDeps } from "./bot/bot.js";
import { logger } from "./shared/logger.js";
import type { QueuePayload } from "./workers/queues/index.js";
import { startPaymentVerificationWorker, startRecoveryWorker, schedulePaymentPolling } from "./workers/processors/payments.js";
import { startFulfillmentWorker, startNotificationWorker } from "./workers/processors/orders.js";
import { startVpsWorker } from "./workers/processors/vps.js";
import { scheduleCloudTasks, startCloudWorkers } from "./workers/processors/cloud.js";
import { seedVpsImages } from "./vps/catalog.js";
import { resetCloudPlansOnce } from "./cloud/reset.js";
import { ProductModel, ensureWalletLedgerIndexes } from "./database/models/index.js";

const config = loadConfig();
const role = process.env.APP_ROLE ?? "all";
const workers: Worker<QueuePayload>[] = [];
let server: Server | undefined;

const MONGO_PRIMARY_TIMEOUT_MS = 60_000;
const MONGO_RETRY_DELAY_MS = 2_000;
const MONGO_BOOTSTRAP_RETRIES = 5;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isNotWritablePrimary(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: number; codeName?: string; message?: string };
  return (
    candidate.code === 10107 ||
    candidate.codeName === "NotWritablePrimary" ||
    candidate.message?.toLowerCase().includes("not primary") === true ||
    candidate.message?.toLowerCase().includes("not writable primary") === true
  );
}

async function waitForWritablePrimary(): Promise<void> {
  const startedAt = Date.now();
  let lastError: unknown;

  while (Date.now() - startedAt < MONGO_PRIMARY_TIMEOUT_MS) {
    try {
      const db = mongoose.connection.db;
      if (!db) throw new Error("MongoDB database handle is not available");

      const hello = await db.admin().command({ hello: 1 });
      if (hello.isWritablePrimary === true || hello.ismaster === true) {
        logger.info(
          {
            setName: hello.setName,
            primary: hello.primary,
          },
          "MongoDB writable primary ready",
        );
        return;
      }

      logger.warn(
        {
          setName: hello.setName,
          primary: hello.primary,
          isWritablePrimary: hello.isWritablePrimary,
          secondary: hello.secondary,
        },
        "MongoDB connected but writable primary is not ready",
      );
    } catch (error: unknown) {
      lastError = error;
      logger.warn({ err: error }, "MongoDB primary check failed; retrying");
    }

    await sleep(MONGO_RETRY_DELAY_MS);
  }

  throw new Error(
    `MongoDB writable primary was not ready within ${MONGO_PRIMARY_TIMEOUT_MS / 1000}s. Check that MONGODB_URI points to the replica-set/Atlas cluster, not a secondary member with directConnection=true.`,
    { cause: lastError },
  );
}

async function runDatabaseBootstrap(): Promise<void> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= MONGO_BOOTSTRAP_RETRIES; attempt += 1) {
    try {
      await waitForWritablePrimary();

      const walletLedgerIndexesRepaired = await ensureWalletLedgerIndexes();
      if (walletLedgerIndexesRepaired) {
        logger.info("Legacy wallet ledger indexes repaired");
      }

      const legacyProducts = await ProductModel.updateMany(
        {
          $or: [
            { category: { $exists: false } },
            { category: null },
            { category: "" },
          ],
        },
        { $set: { category: "Umum" } },
      );
      if (legacyProducts.modifiedCount > 0) {
        logger.info({ count: legacyProducts.modifiedCount }, "Legacy products migrated to default category");
      }

      // Built-in custom product: managed normally from Admin Panel after initial creation.
      // The seed only creates it when missing and never overwrites the admin-managed price/config.
      const chatGptProduct = await ProductModel.findOneAndUpdate(
        { name: "ChatGPT Free Plan Verify Codex", provider: "gpt", fulfillmentType: "CUSTOM" },
        {
          $setOnInsert: {
            name: "ChatGPT Free Plan Verify Codex",
            category: "Umum",
            description: "Create by order melalui GPT Auto API.",
            price: 15000,
            isActive: true,
            fulfillmentType: "CUSTOM",
            provider: "gpt",
            stock: [],
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      );
      logger.info({ productId: chatGptProduct._id, price: chatGptProduct.price }, "ChatGPT custom product ready");

      await ProductModel.updateMany(
        { provider: "gpt", fulfillmentType: "CUSTOM" },
        { $set: { deliveryType: "DYNAMIC_API" } },
      );

      await seedVpsImages();
      logger.info("VPS image catalog ready");
      return;
    } catch (error: unknown) {
      lastError = error;
      if (!isNotWritablePrimary(error) || attempt >= MONGO_BOOTSTRAP_RETRIES) {
        throw error;
      }

      logger.warn(
        {
          attempt,
          maxAttempts: MONGO_BOOTSTRAP_RETRIES,
          err: error,
        },
        "MongoDB lost writable primary during startup; retrying bootstrap",
      );
      await sleep(MONGO_RETRY_DELAY_MS);
    }
  }

  throw lastError instanceof Error ? lastError : new Error("MongoDB bootstrap failed");
}

async function start(): Promise<void> {
  if (!["bot", "worker", "all"].includes(role)) throw new Error("APP_ROLE must be bot, worker, or all");
  logger.info({ role }, "Starting application");
  logger.info("Connecting to MongoDB");
  await mongoose.connect(config.MONGODB_URI, {
    dbName: config.MONGODB_DATABASE_NAME,
    directConnection: false,
    readPreference: "primary",
    retryWrites: true,
    serverSelectionTimeoutMS: 30_000,
  });
  logger.info(
    {
      setName: mongoose.connection.getClient().options.replicaSet,
      directConnection: mongoose.connection.getClient().options.directConnection,
      readPreference: mongoose.connection.getClient().options.readPreference,
    },
    "MongoDB connected",
  );

  await runDatabaseBootstrap();
  const removedPlans = await resetCloudPlansOnce();
  if (removedPlans !== null) logger.warn({ removedPlans }, "Cloud VPS products removed once for the warranty category change");

  await telegramBot.api.setMyCommands([
    { command: "start", description: "Buka menu utama" },
  ]);
  for (const adminTelegramId of config.adminTelegramIds) {
    await telegramBot.api.setMyCommands(
      [
        { command: "start", description: "Buka menu utama" },
        { command: "panel", description: "Buka Admin Panel" },
        { command: "broadcast", description: "Broadcast ke semua user terdaftar" },
      ],
      { scope: { type: "chat", chat_id: Number(adminTelegramId) } },
    );
  }
  logger.info("Telegram command menu configured");

  if (role !== "worker") {
    server = createServer((request, response) => {
      if (request.url === "/health" || request.url === "/ready") {
        const ready = mongoose.connection.readyState === 1 && redis.status === "ready";
        response.writeHead(ready ? 200 : 503, { "content-type": "application/json" });
        response.end(JSON.stringify({ status: ready ? "ok" : "unavailable" }));
        return;
      }
      response.writeHead(404).end();
    });
    server.listen(config.PORT, () => {
      logger.info({ port: config.PORT }, "Health server listening");
    });
  }

  if (role !== "worker") {
    logger.info("Starting Telegram bot polling");
    void telegramBot.start({
      onStart: (botInfo) => logger.info({ username: botInfo.username, id: botInfo.id }, "Telegram bot started"),
    }).catch((error: unknown) => logger.error({ err: error }, "Telegram polling failed"));
  }

  if (role !== "bot") {
    const enqueueFulfillment = async (orderId: string): Promise<void> => {
      await queues["order-fulfillment"].add("fulfill-order", { orderId }, { jobId: `fulfill-${orderId}` });
    };
    const enqueueVpsInstall = async (vpsOrderId: string): Promise<void> => {
      await queues["vps-install"].add("vps-install", { vpsInstallOrderId: vpsOrderId }, { jobId: `vps-${vpsOrderId}`, attempts: 1, removeOnComplete: true });
    };
    const notifyUser = async (telegramId: string, htmlMessage: string): Promise<void> => {
      await telegramBot.api.sendMessage(Number(telegramId), htmlMessage, { parse_mode: "HTML" });
    };
    await schedulePaymentPolling(queues["payment-verification"], config.PAYMENT_INTERVAL_MS);
    await queues["order-recovery"].add("recover-orders", { task: "recover" }, { repeat: { every: 60_000 }, jobId: "recover-orders" });
    await scheduleCloudTasks(queues["cloud-ops"]);
    logger.info("Starting background workers");
    workers.push(
      startPaymentVerificationWorker(redis, gateway, { enqueueFulfillment, enqueueVpsInstall, enqueueCloudServer: cloudDeps.enqueueProvision, notifyUser }),
      startRecoveryWorker(redis, enqueueFulfillment),
      startFulfillmentWorker(redis, telegramBot),
      startNotificationWorker(redis, telegramBot),
      startVpsWorker(redis, telegramBot),
      ...startCloudWorkers(redis, cloudDeps),
    );
    logger.info({ workers: workers.length }, "Background workers started");
  }

  logger.info({ role }, "Application ready");
}

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, "Shutting down");
  await telegramBot.stop();
  await Promise.all(workers.map((worker) => worker.close()));
  await Promise.all(Object.values(queues).map((queue) => queue.close()));
  if (server) await new Promise<void>((resolve, reject) => server?.close((error) => error ? reject(error) : resolve()));
  await queueRedis.quit();
  await redis.quit();
  await mongoose.disconnect();
}

process.once("SIGINT", () => { void shutdown("SIGINT").finally(() => process.exit(0)); });
process.once("SIGTERM", () => { void shutdown("SIGTERM").finally(() => process.exit(0)); });

start().catch((error: unknown) => {
  logger.fatal({ err: error }, "Application startup failed");
  process.exitCode = 1;
});
