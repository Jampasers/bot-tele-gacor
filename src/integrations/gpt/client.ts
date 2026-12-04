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
