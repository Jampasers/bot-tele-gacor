import { isIP } from "node:net";

export type IpBlockCheckResult = {
  blocked: boolean;
  skipped?: boolean;
  reason: string;
  checkedNodes: string[];
  failedNodes: string[];
};

export interface IpBlockCheckOptions {
  port?: number;
  blockedPrefixes?: string[];
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  maxPollAttempts?: number;
  pollIntervalMs?: number;
}

const CHECK_HOST_BASE = "https://check-host.net";
const NODE_CACHE_TTL_MS = 10 * 60_000;

let cachedIdNodes: { nodes: string[]; fetchedAt: number } | null = null;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resetIndonesiaNodesCache(): void {
  cachedIdNodes = null;
}

export function parseBlockedPrefixes(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

async function fetchIndonesiaNodes(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>): Promise<string[]> {
  if (cachedIdNodes && Date.now() - cachedIdNodes.fetchedAt < NODE_CACHE_TTL_MS) {
    return cachedIdNodes.nodes;
  }
  const response = await fetchImpl(`${CHECK_HOST_BASE}/nodes/hosts`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return [];
  const data = (await response.json()) as {
    nodes?: Record<string, { location?: unknown[] }>;
  };
  const nodesObj = data?.nodes;
  if (!nodesObj || typeof nodesObj !== "object") return [];

  const idNodes: string[] = [];
  for (const [host, meta] of Object.entries(nodesObj)) {
    const loc = Array.isArray(meta?.location) ? meta.location : [];
    const country = typeof loc[0] === "string" ? loc[0].toLowerCase() : "";
    if (country === "id") {
      idNodes.push(host);
    }
  }
  const selected = idNodes.slice(0, 3);
  if (selected.length > 0) {
    cachedIdNodes = { nodes: selected, fetchedAt: Date.now() };
  }
  return selected;
}

function classifyTcpNodeResult(rawResult: unknown): "pending" | "ok" | "fail" {
  if (rawResult === null || rawResult === undefined) return "pending";
  if (!Array.isArray(rawResult) || rawResult.length === 0) return "fail";
  const first = rawResult[0];
  if (!first || typeof first !== "object") return "fail";
  const obj = first as Record<string, unknown>;
  if (typeof obj.error === "string" && obj.error.length > 0) return "fail";
  if (typeof obj.time === "number" || typeof obj.address === "string") return "ok";
  return "fail";
}

/**
 * Checks whether a DigitalOcean droplet's public IPv4 is blocked/unreachable from Indonesia.
 * Must be called AFTER SSH port 22 has already been verified reachable from the bot server,
 * so a TCP failure from Indonesian probe nodes accurately indicates Indonesia ISP blocking.
 *
 * Fails open (`blocked: false, skipped: true`) if the external probe service is unavailable,
 * so an external service outage never causes infinite droplet recreation loops.
 */
export async function checkIndonesiaIpBlocked(
  ip: string,
  options: IpBlockCheckOptions = {},
): Promise<IpBlockCheckResult> {
  if (isIP(ip) !== 4) {
    return {
      blocked: false,
      skipped: true,
      reason: "IP bukan IPv4 valid.",
      checkedNodes: [],
      failedNodes: [],
    };
  }

  const prefixes = options.blockedPrefixes ?? parseBlockedPrefixes(process.env.DO_BLOCKED_IP_PREFIXES);
  const matchedPrefix = prefixes.find((prefix) => ip.startsWith(prefix));
  if (matchedPrefix) {
    return {
      blocked: true,
      reason: `IP ${ip} cocok dengan prefix terblokir (${matchedPrefix}).`,
      checkedNodes: ["prefix-list"],
      failedNodes: ["prefix-list"],
    };
  }

  const fetchImpl = options.fetch ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const port = options.port ?? 22;
  const maxPollAttempts = options.maxPollAttempts ?? 7;
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;

  try {
    const idNodes = await fetchIndonesiaNodes(fetchImpl);
    if (!idNodes.length) {
      return {
        blocked: false,
        skipped: true,
        reason: "Node probe Indonesia tidak tersedia saat ini; lanjutkan.",
        checkedNodes: [],
        failedNodes: [],
      };
    }

    const params = new URLSearchParams({ host: `${ip}:${port}` });
    for (const node of idNodes) {
      params.append("node", node);
    }

    const initResp = await fetchImpl(`${CHECK_HOST_BASE}/check-tcp?${params.toString()}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!initResp.ok) {
      return {
        blocked: false,
        skipped: true,
        reason: `Probe Indonesia HTTP ${initResp.status}; dilewati.`,
        checkedNodes: [],
        failedNodes: [],
      };
    }

    const initJson = (await initResp.json()) as { ok?: number; request_id?: string };
    const requestId = initJson?.request_id;
    if (!initJson?.ok || !requestId) {
      return {
        blocked: false,
        skipped: true,
        reason: "Probe Indonesia tidak mengembalikan request_id; dilewati.",
        checkedNodes: [],
        failedNodes: [],
      };
    }

    let lastResults: Record<string, unknown> = {};
    for (let attempt = 0; attempt < maxPollAttempts; attempt += 1) {
      await sleep(pollIntervalMs);
      const resResp = await fetchImpl(`${CHECK_HOST_BASE}/check-result/${encodeURIComponent(requestId)}`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!resResp.ok) continue;
      const body = (await resResp.json()) as Record<string, unknown>;
      if (body && typeof body === "object") {
        lastResults = body;
      }

      const states = idNodes.map((node) => classifyTcpNodeResult(lastResults[node]));
      if (states.some((s) => s === "ok")) {
        return {
          blocked: false,
          reason: `IP ${ip} dapat diakses dari Indonesia.`,
          checkedNodes: idNodes,
          failedNodes: idNodes.filter((n) => classifyTcpNodeResult(lastResults[n]) === "fail"),
        };
      }
      if (states.every((s) => s !== "pending")) {
        break;
      }
    }

    const checkedNodes = idNodes.filter((n) => classifyTcpNodeResult(lastResults[n]) !== "pending");
    const failedNodes = checkedNodes.filter((n) => classifyTcpNodeResult(lastResults[n]) === "fail");
    const okNodes = checkedNodes.filter((n) => classifyTcpNodeResult(lastResults[n]) === "ok");

    if (checkedNodes.length > 0 && okNodes.length === 0 && failedNodes.length === checkedNodes.length) {
      return {
        blocked: true,
        reason: `IP ${ip} gagal diakses dari semua node Indonesia (${failedNodes.join(", ")}).`,
        checkedNodes,
        failedNodes,
      };
    }

    return {
      blocked: false,
      skipped: checkedNodes.length === 0,
      reason:
        checkedNodes.length === 0
          ? "Probe Indonesia timeout tanpa hasil; dilewati."
          : `IP ${ip} dapat diakses dari Indonesia.`,
      checkedNodes,
      failedNodes,
    };
  } catch (error: unknown) {
    return {
      blocked: false,
      skipped: true,
      reason: "Probe blokir IP Indonesia gagal dihubungi (" + (error instanceof Error ? error.message : String(error)) + "); dilewati.",
      checkedNodes: [],
      failedNodes: [],
    };
  }
}
