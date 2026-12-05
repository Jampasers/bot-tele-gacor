import axios, { type AxiosInstance } from "axios";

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
      console.log(
        "[GPT API] -> " + (config.method ?? "GET").toUpperCase() + " " + (config.baseURL ?? "") + (config.url ?? ""),
      );
      return config;
    });

    this.http.interceptors.response.use(
      (response) => {
        const startedAt = (response.config as typeof response.config & { __gptStartedAt?: number }).__gptStartedAt;
        console.log(
          "[GPT API] <- " + response.status + " " + (response.config.method ?? "GET").toUpperCase() + " " + (response.config.baseURL ?? "") + (response.config.url ?? "") + " (" + (startedAt ? Date.now() - startedAt : "?") + "ms)",
        );
        return response;
      },
      (error) => {
        const config = error?.config;
        const startedAt = config?.__gptStartedAt;
        console.error(
          "[GPT API] !! " + (error?.response?.status ?? "ERR") + " " + (config?.method ?? "GET").toUpperCase() + " " + (config?.baseURL ?? "") + (config?.url ?? "") + " (" + (startedAt ? Date.now() - startedAt : "?") + "ms): " + (error?.message ?? "Unknown error"),
        );
        return Promise.reject(error);
      },
    );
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
