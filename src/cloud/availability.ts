import { CloudCredentialModel } from "../models/Cloud.js";
import { providerFor } from "./credentials.js";
import type { CloudDeps } from "./deps.js";
import type { CloudProviderName, CloudRegion, CloudSize } from "./types.js";

const TTL_MS = 10 * 60_000;
const cache = new Map<CloudProviderName, { sizes: CloudSize[]; at: number }>();

/** For tests. */
export function clearAvailabilityCache(): void { cache.clear(); }

/**
 * The regions of a product that the provider can fill right now. Linode sells out plans per region; DigitalOcean
 * already limits regions when the product is set up. When the provider cannot be asked, nothing is hidden:
 * the order itself still fails safely and is refunded.
 */
export async function openRegions<T extends CloudRegion>(deps: CloudDeps, provider: CloudProviderName, size: string, regions: readonly T[]): Promise<T[]> {
  if (provider !== "linode") return [...regions];
  let sizes = cache.get(provider);
  if (!sizes || deps.now().getTime() - sizes.at > TTL_MS) {
    try {
      const credential = await CloudCredentialModel.findOne({ provider, enabled: true, status: { $ne: "invalid" } }).sort({ priority: 1 }).select("_id").lean();
      if (!credential) return [...regions];
      sizes = { sizes: await (await providerFor(deps, credential._id)).sizes(), at: deps.now().getTime() };
      cache.set(provider, sizes);
    } catch {
      return [...regions];
    }
  }
  const found = sizes.sizes.find((item) => item.slug === size);
  if (!found) return [];
  return found.regions.length ? regions.filter((region) => found.regions.includes(region.slug)) : [...regions];
}
