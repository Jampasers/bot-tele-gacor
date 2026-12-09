import { createServer, type Server } from "node:http";
import type { Worker } from "bullmq";
import mongoose from "mongoose";
import { loadConfig } from "./config/env.js";
import { telegramBot, redis, queueRedis, queues, gateway } from "./bot/bot.js";
import { logger } from "./shared/logger.js";
import type { QueuePayload } from "./workers/queues/index.js";
import { startPaymentVerificationWorker, startRecoveryWorker, schedulePaymentPolling } from "./workers/processors/payments.js";
import { startFulfillmentWorker, startNotificationWorker } from "./workers/processors/orders.js";
import { startVpsWorker } from "./workers/processors/vps.js";
import { seedVpsImages } from "./modules/vps/catalog.js";
import { ProductModel, ensureWalletLedgerIndexes } from "./database/models/index.js";

const config = loadConfig();
const role = process.env.APP_ROLE ?? "all";
const workers: Worker<QueuePayload>[] = [];
let server: Server | undefined;

async function start(): Promise<void> {
  if (!["bot", "worker", "all"].includes(role)) throw new Error("APP_ROLE must be bot, worker, or all");
  logger.info({ role }, "Starting application");
  logger.info("Connecting to MongoDB");
  await mongoose.connect(config.MONGODB_URI, { dbName: config.MONGODB_DATABASE_NAME });
  logger.info("MongoDB connected");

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

  await telegramBot.api.setMyCommands([
    { command: "start", description: "Buka menu utama" },
  ]);
  for (const adminTelegramId of config.adminTelegramIds) {
    await telegramBot.api.setMyCommands(
      [
        { command: "start", description: "Buka menu utama" },
        { command: "panel", description: "Buka Admin Panel" },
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
      await queues["order-fulfillment"].add("fulfill-order", { orderId }, { jobId: `fulfill:${orderId}` });
    };
    await schedulePaymentPolling(queues["payment-verification"], config.PAYMENT_INTERVAL_MS);
    await queues["order-recovery"].add("recover-orders", { task: "recover" }, { repeat: { every: 60_000 }, jobId: "recover-orders" });
    logger.info("Starting background workers");
    workers.push(
      startPaymentVerificationWorker(redis, gateway, enqueueFulfillment),
      startRecoveryWorker(redis, enqueueFulfillment),
      startFulfillmentWorker(redis, telegramBot),
      startNotificationWorker(redis, telegramBot),
      startVpsWorker(redis, telegramBot),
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
