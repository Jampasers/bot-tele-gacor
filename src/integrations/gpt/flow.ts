// Alur:
//   jobs/create -> poll -> jobs/check-offers -> poll
//     |- ada offer eligible (plus.state === "eligible") -> notifyAdmin -> ulang create
//     `- tidak ada offer                                -> jobs/oauth -> poll -> notifyUser

import type { GptApiClient, CheckOfferEntry, AccountDetail, RouterEntry } from "./client.js";
import { pollUntilDone } from "./poller.js";

export interface GptFlowConfig {
  client: GptApiClient;
  /** Kirim notif offer ke admin. Caller handle Telegram error. */
  notifyAdmin: (message: string) => Promise<void>;
  /** Kirim hasil akun ke user. */
  notifyUser: (accounts: AccountDetail[], routerEntries: RouterEntry[]) => Promise<void>;
  /** Guard infinite loop kalau tiap create terus ketemu offer. Default 5. */
  maxCreateRetries?: number;
  pollTimeoutMs?: number;
  accountCount?: number;
}

export interface GptFlowResult {
  loopsRan: number;
  offersFound: CheckOfferEntry[];
  finalAccounts: AccountDetail[];
  finalRouterEntries: RouterEntry[];
}

function isEligibleOffer(entry: CheckOfferEntry): boolean {
  return entry.ok && entry.plus.state === "eligible";
}

function buildOfferMessage(entries: CheckOfferEntry[]): string {
  const eligible = entries.filter(isEligibleOffer);
  const lines = eligible.map(
    (e) =>
      `Email      : ${e.account.email}\n` +
      `  plan     : ${e.account.plan_type} | country: ${e.account.country}\n` +
      `  plus     : ${e.plus.state} - ${e.plus.reason}\n` +
      `  business : ${e.business.state} - ${e.business.reason}`,
  );
  return `Offer ditemukan (${eligible.length} akun)\n\n${lines.join("\n\n")}`;
}

export async function runGptFlow(config: GptFlowConfig): Promise<GptFlowResult> {
  const {
    client,
    notifyAdmin,
    notifyUser,
    maxCreateRetries = 5,
    pollTimeoutMs = 10 * 60 * 1_000,
    accountCount = 1,
  } = config;

  let loopsRan = 0;
  const allOffersFound: CheckOfferEntry[] = [];

  for (let attempt = 0; attempt < maxCreateRetries; attempt++) {
    loopsRan++;

    // 1. Buat akun baru
    const createSubmit = await client.createJob(accountCount);
    const createJob = await pollUntilDone(client, createSubmit.job_id, { timeoutMs: pollTimeoutMs });
    if (createJob.status !== "success") {
      throw new Error(
        `jobs/create failed: status=${createJob.status} error=${createJob.error ?? "unknown"}`,
      );
    }

    // 2. Check offers
    const checkSubmit = await client.checkOffersJob();
    const checkJob = await pollUntilDone(client, checkSubmit.job_id, { timeoutMs: pollTimeoutMs });
    if (checkJob.status !== "success") {
      throw new Error(
        `jobs/check-offers failed: status=${checkJob.status} error=${checkJob.error ?? "unknown"}`,
      );
    }

    const offerEntries = checkJob.result as CheckOfferEntry[];
    const hasOffer = offerEntries.some(isEligibleOffer);

    if (hasOffer) {
      allOffersFound.push(...offerEntries.filter(isEligibleOffer));
      await notifyAdmin(buildOfferMessage(offerEntries));
      continue;
    }

    // 3. Tidak ada offer -> oauth
    const oauthSubmit = await client.oauthJob();
    const oauthJob = await pollUntilDone(client, oauthSubmit.job_id, { timeoutMs: pollTimeoutMs });
    if (oauthJob.status !== "success") {
      throw new Error(
        `jobs/oauth failed: status=${oauthJob.status} error=${oauthJob.error ?? "unknown"}`,
      );
    }

    const oauthData = oauthJob.result as {
      new_count: number;
      total_tokens: number;
      router_entries: RouterEntry[];
      accounts: AccountDetail[];
    };

    await notifyUser(oauthData.accounts, oauthData.router_entries);

    return {
      loopsRan,
      offersFound: allOffersFound,
      finalAccounts: oauthData.accounts,
      finalRouterEntries: oauthData.router_entries,
    };
  }

  throw new Error(
    `runGptFlow: maxCreateRetries (${maxCreateRetries}) habis tanpa berhasil oauth. ` +
      `Semua iterasi menemukan offer dan telah dikirim ke admin.`,
  );
}
