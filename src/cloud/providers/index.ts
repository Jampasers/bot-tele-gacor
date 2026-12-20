import type { FetchLike } from "../http.js";
import type { CloudProvider, CloudProviderName } from "../types.js";
import { DigitalOceanProvider } from "./digitalocean.js";
import { LinodeProvider } from "./linode.js";

export function createProvider(name: CloudProviderName, token: string, fetchImpl?: FetchLike): CloudProvider {
  return name === "digitalocean" ? new DigitalOceanProvider(token, fetchImpl) : new LinodeProvider(token, fetchImpl);
}
