import { CloudProviderError, type CloudErrorKind } from "./types.js";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export type Json = Record<string, unknown>;

export function asRecord(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CloudProviderError("api");
  return value as Json;
}
export const asString = (value: unknown): string => (typeof value === "string" ? value : "");
export const asNumber = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
export const asStrings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
export const asArray = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new CloudProviderError("api");
  return value;
};
export function asId(value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new CloudProviderError("api");
  return String(value);
}

function errorKind(status: number, body: string): CloudErrorKind {
  if (status === 401) return "invalid_token";
  if (status === 404) return "not_found";
  if (status === 408) return "timeout";
  if (status === 429) return "rate_limit";
  if (status >= 400 && status < 500 && /limit/i.test(body) && /droplet|linode|server|active services|exceed/i.test(body)) return "limit_reached";
  if (status === 403) return "permission";
  if (status === 400 || status === 422) return "validation";
  return "api";
}

/** No automatic retries: a repeated create could bill the owner twice. */
export class CloudHttp {
  readonly #token: string;
  constructor(private readonly baseUrl: string, token: string, private readonly fetchImpl: FetchLike = fetch, private readonly timeoutMs = 30_000) {
    if (!token || token.length > 1024 || /\s|\0/.test(token)) throw new CloudProviderError("invalid_token");
    this.#token = token;
  }

  async request(path: string, method: "GET" | "POST" | "PUT" | "DELETE" = "GET", body?: Json): Promise<Json> {
    const mutation = method !== "GET";
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers: { Authorization: "Bearer " + this.#token, "Content-Type": "application/json", Accept: "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error",
      });
      text = await response.text();
    } catch (error: unknown) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new CloudProviderError(timedOut ? "timeout" : "network", mutation);
    }
    if (!response.ok) {
      const uncertain = mutation && (response.status >= 500 || response.status === 408);
      throw new CloudProviderError(errorKind(response.status, text.slice(0, 2000)), uncertain, response.status);
    }
    if (!text.trim()) return {};
    try {
      return asRecord(JSON.parse(text));
    } catch {
      throw new CloudProviderError("api", mutation);
    }
  }
}
