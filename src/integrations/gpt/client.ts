import axios, { type AxiosInstance } from "axios";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";

const GPT_LOG_FILE = resolve(process.cwd(), "gpt.txt");

function gptLog(label: string, value: unknown): void {
  const entry = "\n[" + new Date().toISOString() + "] " + label + "\n" +
    (typeof value === "string" ? value : JSON.stringify(value, null, 2)) + "\n";
  console.log(entry.trimEnd());
  appendFileSync(GPT_LOG_FILE, entry, "utf8");
}

export interface GptJobSubmitResult {
  job_id: string;
  type: string;
  status: string;
}

export interface GptJobDetail {
  id: string;
  type: string;
  status: "queued" | "running" | "success" | "failed" | "cancelled";
  result: CheckOfferEntry[] | OAuthResult | null;
  error: string | null;
  progress: { lines_total: number; last_line: string } | null;
}

export interface CheckOfferEntry {
  email: string;
  ok: boolean;
  account: {
    email: string;
    name: string;
    account_id: string;
    plan_type: string;
    country: string;
  };
  plus: { state: string; campaign: string; reason: string };
  business: { state: string; campaign: string; reason: string };
}

export interface RouterEntry {
  email: string;
  accessToken: string;
  refreshToken: string;
  idToken: string;
}

export interface AccountDetail {
  email: string;
  expires: string;
  is_expired: boolean;
  plan_type: string;
  country: string;
  has_access_token: boolean;
  has_refresh_token: boolean;
  has_id_token: boolean;
  saved_at: string;
}

export interface OAuthResult {
  new_count: number;
  total_tokens: number;
  router_entries: RouterEntry[];
  accounts: AccountDetail[];
}

export class GptApiClient {
  private http: AxiosInstance;

  constructor(baseUrl: string, apiKey?: string) {
    this.http = axios.create({
      baseURL: baseUrl.replace(/\/$/, "") + "/api/v1",
      timeout: 30_000,
      headers: apiKey ? { "X-API-Key": apiKey } : {},
    });

    this.http.interceptors.request.use((config) => {
      const startedAt = Date.now();
      (config as typeof config & { __gptStartedAt?: number }).__gptStartedAt = startedAt;
      gptLog("REQUEST", {
        method: (config.method ?? "GET").toUpperCase(),
        url: (config.baseURL ?? "") + (config.url ?? ""),
        headers: config.headers,
        body: config.data ?? null,
      });
      return config;
    });

    this.http.interceptors.response.use(
      (response) => {
        const startedAt = (response.config as typeof response.config & { __gptStartedAt?: number }).__gptStartedAt;
        gptLog("RESPONSE", {
          status: response.status,
          statusText: response.statusText,
          method: (response.config.method ?? "GET").toUpperCase(),
          url: (response.config.baseURL ?? "") + (response.config.url ?? ""),
          durationMs: startedAt ? Date.now() - startedAt : null,
          headers: response.headers,
          body: response.data,
        });
        return response;
      },
      (error) => {
        const config = error?.config;
        const startedAt = config?.__gptStartedAt;
        gptLog("ERROR", {
          status: error?.response?.status ?? null,
          statusText: error?.response?.statusText ?? null,
          method: (config?.method ?? "GET").toUpperCase(),
          url: (config?.baseURL ?? "") + (config?.url ?? ""),
          durationMs: startedAt ? Date.now() - startedAt : null,
          requestHeaders: config?.headers ?? null,
          requestBody: config?.data ?? null,
          responseHeaders: error?.response?.headers ?? null,
          responseBody: error?.response?.data ?? null,
          message: error?.message ?? "Unknown error",
        });
        return Promise.reject(error);
      },
    ); );
  }

  async createJob(accountCount = 1, proxy?: string): Promise<GptJobSubmitResult> {
    const { data } = await this.http.post<GptJobSubmitResult>("/jobs/create", {
      account_count: accountCount,
      proxy: proxy ?? null,
    });
    return data;
  }

  async checkOffersJob(filter = "", proxy?: string): Promise<GptJobSubmitResult> {
    const { data } = await this.http.post<GptJobSubmitResult>("/jobs/check-offers", {
      filter,
      include_expired: false,
      proxy: proxy ?? null,
    });
    return data;
  }

  async oauthJob(filter = "", proxy?: string): Promise<GptJobSubmitResult> {
    const { data } = await this.http.post<GptJobSubmitResult>("/jobs/oauth", {
      filter,
      proxy: proxy ?? null,
    });
    return data;
  }

  async getJob(jobId: string): Promise<GptJobDetail> {
    const { data } = await this.http.get<GptJobDetail>(`/jobs/${jobId}`);
    return data;
  }
}
