import { UserModel } from "../database/models/index.js";

export interface BroadcastApi {
  copyMessage: (chatId: number | string, fromChatId: number | string, messageId: number) => Promise<unknown>;
  sendMessage?: (chatId: number | string, text: string, other?: { parse_mode?: "HTML" }) => Promise<unknown>;
}

export type BroadcastPayload =
  | { kind: "copy"; fromChatId: number | string; messageId: number }
  | { kind: "text"; text: string; parseMode?: "HTML" };

export interface BroadcastProgress {
  total: number;
  processed: number;
  sent: number;
  blocked: number;
  failed: number;
}

export interface BroadcastResult extends BroadcastProgress {
  durationMs: number;
}

export interface BroadcastOptions {
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onProgress?: (progress: BroadcastProgress) => void | Promise<void>;
  progressIntervalCount?: number;
  progressIntervalMs?: number;
}

const DEFAULT_DELAY_MS = 50;
const DEFAULT_PROGRESS_COUNT = 25;
const DEFAULT_PROGRESS_MS = 3_000;

let broadcastActive = false;

export function isBroadcastRunning(): boolean {
  return broadcastActive;
}

export async function runExclusiveBroadcast<T>(task: () => Promise<T>): Promise<T> {
  if (broadcastActive) {
    throw new Error("Broadcast lain sedang berjalan. Tunggu hingga selesai.");
  }
  broadcastActive = true;
  try {
    return await task();
  } finally {
    broadcastActive = false;
  }
}

export function normalizeRecipientIds(rawIds: Iterable<string | number>): string[] {
  const unique = new Set<string>();
  for (const raw of rawIds) {
    const normalized = String(raw).trim();
    if (/^\d+$/.test(normalized)) {
      unique.add(normalized);
    }
  }
  return [...unique];
}

export async function getRegisteredUserTelegramIds(): Promise<string[]> {
  const users = await UserModel.find({}).select("telegramId").lean();
  return normalizeRecipientIds(users.map((user) => user.telegramId));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface TelegramErrorLike {
  error_code?: number;
  description?: string;
  parameters?: {
    retry_after?: number;
  };
}

export function getRetryAfterSeconds(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const candidate = error as TelegramErrorLike;
  if (candidate.error_code !== 429) return null;
  const retryAfter = candidate.parameters?.retry_after;
  if (typeof retryAfter !== "number" || !Number.isFinite(retryAfter) || retryAfter <= 0) {
    return 1;
  }
  return retryAfter;
}

export function isBlockedOrUnavailableError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as TelegramErrorLike;
  if (candidate.error_code === 403) return true;
  if (candidate.error_code === 400) {
    const desc = (candidate.description ?? "").toLowerCase();
    return (
      desc.includes("chat not found") ||
      desc.includes("user not found") ||
      desc.includes("user is deactivated") ||
      desc.includes("bot can't send messages to bots") ||
      desc.includes("peer_id_invalid")
    );
  }
  return false;
}

async function deliverSingle(api: BroadcastApi, chatId: string, payload: BroadcastPayload): Promise<void> {
  if (payload.kind === "copy") {
    await api.copyMessage(chatId, payload.fromChatId, payload.messageId);
    return;
  }
  if (!api.sendMessage) {
    throw new Error("BroadcastApi.sendMessage tidak tersedia untuk payload text.");
  }
  await api.sendMessage(chatId, payload.text, payload.parseMode ? { parse_mode: payload.parseMode } : undefined);
}

export async function broadcastToRecipients(
  api: BroadcastApi,
  recipientIds: Iterable<string | number>,
  payload: BroadcastPayload,
  options: BroadcastOptions = {},
): Promise<BroadcastResult> {
  const uniqueIds = normalizeRecipientIds(recipientIds);
  const total = uniqueIds.length;
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;
  const progressIntervalCount = options.progressIntervalCount ?? DEFAULT_PROGRESS_COUNT;
  const progressIntervalMs = options.progressIntervalMs ?? DEFAULT_PROGRESS_MS;

  const startedAt = Date.now();
  let processed = 0;
  let sent = 0;
  let blocked = 0;
  let failed = 0;
  let lastProgressAt = startedAt;

  for (let index = 0; index < total; index += 1) {
    const chatId = uniqueIds[index]!;
    try {
      await deliverSingle(api, chatId, payload);
      sent += 1;
    } catch (firstError: unknown) {
      const retryAfter = getRetryAfterSeconds(firstError);
      if (retryAfter !== null) {
        await sleep(retryAfter * 1000 + 200);
        try {
          await deliverSingle(api, chatId, payload);
          sent += 1;
        } catch (retryError: unknown) {
          if (isBlockedOrUnavailableError(retryError)) {
            blocked += 1;
          } else {
            failed += 1;
          }
        }
      } else if (isBlockedOrUnavailableError(firstError)) {
        blocked += 1;
      } else {
        failed += 1;
      }
    }

    processed += 1;

    if (options.onProgress && processed < total) {
      const now = Date.now();
      if (processed % progressIntervalCount === 0 || now - lastProgressAt >= progressIntervalMs) {
        lastProgressAt = now;
        try {
          await options.onProgress({ total, processed, sent, blocked, failed });
        } catch {
          // Abaikan error update pesan progres agar broadcast tetap jalan.
        }
      }
    }

    if (delayMs > 0 && index < total - 1) {
      await sleep(delayMs);
    }
  }

  return {
    total,
    processed,
    sent,
    blocked,
    failed,
    durationMs: Date.now() - startedAt,
  };
}
