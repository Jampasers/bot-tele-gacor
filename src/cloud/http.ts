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
  // Linode answers 403 when a plan is sold out in a region; that is not a missing permission.
  if (status >= 400 && status < 500 && /not currently available/i.test(body)) return "unavailable";
  if (status === 403) return "permission";
  if (status === 400 || status === 422) return "validation";
  return "api";
}

/** The provider's own short explanation: Linode sends errors[].reason, DigitalOcean sends message. */
export function providerReason(body: string, secrets: readonly string[]): string {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return ""; }
  if (!parsed || typeof parsed !== "object") return "";
  const record = parsed as Json;
  const parts = Array.isArray(record.errors)
    ? record.errors.map((item) => {
      const error = item && typeof item === "object" ? item as Json : {};
      const field = asString(error.field);
      return (field ? field + ": " : "") + asString(error.reason);
    })
    : [asString(record.message)];
  let text = parts.filter((part) => part.trim()).join("; ");
  for (const secret of secrets) if (secret.length >= 4) text = text.split(secret).join("***");
  // Control characters are removed so the reason stays on one line in chats and logs.
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
}

/** No automatic retries: a repeated create could bill the owner twice. */
export class CloudHttp {
  readonly #token: string;
  constructor(private readonly baseUrl: string, token: string, private readonly fetchImpl: FetchLike = fetch, private readonly timeoutMs = 30_000) {
    if (!token || token.length > 1024 || /\s|\0/.test(token)) throw new CloudProviderError("invalid_token");
    this.#token = token;
  }

  /** `secrets` are values sent in the body (passwords) that must be cut out of any error the provider echoes back. */
  async request(path: string, method: "GET" | "POST" | "PUT" | "DELETE" = "GET", body?: Json, secrets: readonly string[] = []): Promise<Json> {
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
      throw new CloudProviderError(errorKind(response.status, text.slice(0, 2000)), uncertain, response.status, providerReason(text.slice(0, 4000), [this.#token, ...secrets]));
    }
    if (!text.trim()) return {};
    try {
      return asRecord(JSON.parse(text));
    } catch {
      throw new CloudProviderError("api", mutation);
    }
  }
}
