import type { GptApiClient, GptJobDetail } from "./client.js";

export interface PollOptions {
  intervalMs?: number;
  timeoutMs?: number;
  onProgress?: (job: GptJobDetail) => void;
}

const TERMINAL_STATUSES = new Set(["success", "failed", "cancelled"]);

export async function pollUntilDone(
  client: GptApiClient,
  jobId: string,
  opts: PollOptions = {},
): Promise<GptJobDetail> {
  const intervalMs = opts.intervalMs ?? 3_000;
  const timeoutMs = opts.timeoutMs ?? 10 * 60 * 1_000;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if (Date.now() > deadline) {
      throw new Error(`GPT poll timeout: job ${jobId} exceeded ${timeoutMs}ms`);
    }

    let job: GptJobDetail;
    try {
      job = await client.getJob(jobId);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      const message = error instanceof Error ? error.message : String(error);
      const transient = code === "ECONNABORTED" || code === "ETIMEDOUT" || message.includes("timeout");

      if (transient && Date.now() < deadline) {
        console.warn("[gpt:poll:retry]", { jobId, message });
        await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
        continue;
      }

      throw error;
    }

    if (opts.onProgress) {
      opts.onProgress(job);
    }

    if (TERMINAL_STATUSES.has(job.status)) {
      return job;
    }

    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
  }
}
