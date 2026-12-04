// GptProvider - implementasi ProductProvider yang fulfill order
// dengan menjalankan runGptFlow dan mengemas hasilnya sebagai
// array string siap kirim ke user lewat bot.

import { GptApiClient, type AccountDetail, type RouterEntry } from "../../integrations/gpt/client.js";
import { runGptFlow } from "../../integrations/gpt/flow.js";
import type { ProductProvider } from "./provider.js";
import { loadConfig } from "../../config/env.js";

const config = loadConfig();

let gptClientInstance: GptApiClient | null = null;

function getGptClient(): GptApiClient {
  if (!gptClientInstance) {
    gptClientInstance = new GptApiClient(
      config.GPT_API_BASE_URL,
      config.GPT_API_KEY,
    );
  }
  return gptClientInstance;
}

function formatAccountResult(account: AccountDetail, entry: RouterEntry): string {
  return [
    `Email          : ${account.email}`,
    `Plan           : ${account.plan_type}`,
    `Country        : ${account.country}`,
    `Expires        : ${account.expires}`,
    `Expired        : ${account.is_expired ? "Ya" : "Tidak"}`,
    `Access Token   : ${entry.accessToken}`,
    `Refresh Token  : ${entry.refreshToken}`,
    `ID Token       : ${entry.idToken}`,
  ].join("\n");
}

export class GptProvider implements ProductProvider {
  private adminNotify: (message: string) => Promise<void>;

  constructor(adminNotify: (message: string) => Promise<void>) {
    this.adminNotify = adminNotify;
  }

  async checkAvailability(_productId: string, _quantity: number): Promise<boolean> {
    return true;
  }

  async fulfillOrder(input: {
    orderId: string;
    productId: string;
    quantity: number;
  }): Promise<string[]> {
    const results: string[] = [];

    for (let i = 0; i < input.quantity; i++) {
      let capturedAccounts: AccountDetail[] = [];
      let capturedEntries: RouterEntry[] = [];

      await runGptFlow({
        client: getGptClient(),
        notifyAdmin: this.adminNotify,
        notifyUser: async (accounts, routerEntries) => {
          capturedAccounts = accounts;
          capturedEntries = routerEntries;
        },
        maxCreateRetries: config.GPT_MAX_CREATE_RETRIES,
        pollTimeoutMs: config.GPT_POLL_TIMEOUT_MS,
        accountCount: 1,
      });

      for (const account of capturedAccounts) {
        const entry = capturedEntries.find((e) => e.email === account.email);
        if (entry) {
          results.push(formatAccountResult(account, entry));
        }
      }
    }

    if (results.length === 0) {
      throw new Error(`GptProvider: fulfillOrder orderId=${input.orderId} produced no accounts`);
    }

    return results;
  }

  async getFulfillmentStatus(
    _orderId: string,
  ): Promise<"PENDING" | "PROCESSING" | "FULFILLED" | "FAILED"> {
    return "PENDING";
  }

  async getResult(orderId: string): Promise<string[]> {
    throw new Error(`GptProvider.getResult: gunakan FulfillmentModel untuk orderId=${orderId}`);
  }
}
