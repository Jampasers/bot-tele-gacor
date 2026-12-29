import { describe, expect, it, vi } from "vitest";
import {
  broadcastToRecipients,
  getRetryAfterSeconds,
  isBlockedOrUnavailableError,
  isBroadcastRunning,
  normalizeRecipientIds,
  runExclusiveBroadcast,
  type BroadcastApi,
} from "../../src/services/broadcast.js";

describe("broadcast service", () => {
  it("normalizes and deduplicates recipient telegram IDs", () => {
    expect(normalizeRecipientIds(["1001", " 1002 ", 1001, "", "abc", "-100999", "1003"])).toEqual([
      "1001",
      "1002",
      "1003",
    ]);
  });

  it("classifies Telegram 429 and blocked/unavailable errors accurately", () => {
    expect(getRetryAfterSeconds({ error_code: 429, parameters: { retry_after: 3 } })).toBe(3);
    expect(getRetryAfterSeconds({ error_code: 429 })).toBe(1);
    expect(getRetryAfterSeconds({ error_code: 403 })).toBeNull();

    expect(isBlockedOrUnavailableError({ error_code: 403, description: "Forbidden: bot was blocked by the user" })).toBe(true);
    expect(isBlockedOrUnavailableError({ error_code: 400, description: "Bad Request: chat not found" })).toBe(true);
    expect(isBlockedOrUnavailableError({ error_code: 500, description: "Internal Server Error" })).toBe(false);
  });

  it("copies message to all unique registered recipients and reports progress", async () => {
    const copyMessage = vi.fn().mockResolvedValue({ message_id: 1 });
    const sleep = vi.fn().mockResolvedValue(undefined);
    const onProgress = vi.fn();
    const api: BroadcastApi = { copyMessage };

    const result = await broadcastToRecipients(
      api,
      ["101", "102", "101", "103"],
      { kind: "copy", fromChatId: 999, messageId: 42 },
      { delayMs: 10, sleep, onProgress, progressIntervalCount: 2, progressIntervalMs: 60_000 },
    );

    expect(copyMessage).toHaveBeenCalledTimes(3);
    expect(copyMessage).toHaveBeenNthCalledWith(1, "101", 999, 42);
    expect(copyMessage).toHaveBeenNthCalledWith(2, "102", 999, 42);
    expect(copyMessage).toHaveBeenNthCalledWith(3, "103", 999, 42);
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(onProgress).toHaveBeenCalledWith({
      total: 3,
      processed: 2,
      sent: 2,
      blocked: 0,
      failed: 0,
    });
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      total: 3,
      processed: 3,
      sent: 3,
      blocked: 0,
      failed: 0,
    });
  });

  it("retries on 429 and continues past blocked or failed recipients", async () => {
    const copyMessage = vi.fn()
      .mockRejectedValueOnce({ error_code: 429, parameters: { retry_after: 2 } })
      .mockResolvedValueOnce({ message_id: 10 }) // retry succeeds for user 1
      .mockRejectedValueOnce({ error_code: 403, description: "Forbidden: bot was blocked by the user" }) // user 2 blocked
      .mockRejectedValueOnce({ error_code: 400, description: "Bad Request: chat not found" }) // user 3 unavailable
      .mockRejectedValueOnce({ error_code: 500, description: "Internal error" }); // user 4 failed

    const sleep = vi.fn().mockResolvedValue(undefined);
    const api: BroadcastApi = { copyMessage };

    const result = await broadcastToRecipients(
      api,
      ["1", "2", "3", "4"],
      { kind: "copy", fromChatId: 999, messageId: 77 },
      { delayMs: 0, sleep },
    );

    expect(sleep).toHaveBeenCalledWith(2200);
    expect(result).toMatchObject({
      total: 4,
      processed: 4,
      sent: 1,
      blocked: 2,
      failed: 1,
    });
  });

  it("supports plain text broadcast payloads via sendMessage", async () => {
    const copyMessage = vi.fn();
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 5 });
    const api: BroadcastApi = { copyMessage, sendMessage };

    const result = await broadcastToRecipients(
      api,
      ["201", "202"],
      { kind: "text", text: "Promo spesial!" },
      { delayMs: 0 },
    );

    expect(copyMessage).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenNthCalledWith(1, "201", "Promo spesial!", undefined);
    expect(sendMessage).toHaveBeenNthCalledWith(2, "202", "Promo spesial!", undefined);
    expect(result.sent).toBe(2);
  });

  it("prevents concurrent broadcast execution with runExclusiveBroadcast", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = runExclusiveBroadcast(async () => {
      expect(isBroadcastRunning()).toBe(true);
      await gate;
      return "done";
    });

    await expect(runExclusiveBroadcast(async () => "second")).rejects.toThrow("Broadcast lain sedang berjalan");

    release();
    await expect(first).resolves.toBe("done");
    expect(isBroadcastRunning()).toBe(false);
  });
});
