import { DigitalOceanClient, buildRootPasswordUserData, type DoDroplet } from "./digitalOcean.js";
import { checkIndonesiaIpBlocked, type IpBlockCheckResult } from "./ipBlockCheck.js";
import { execSsh } from "./ssh.js";
import { generatePassword } from "./windowsInstaller.js";

export interface ProvisionDoInput {
  orderNumber: string;
  region: string;
  size: string;
  imageSlug: string;
  maxBlockedIpRetries?: number;
}

export interface ProvisionDoResult {
  dropletId: number;
  dropletName: string;
  publicIp: string;
  rootPassword: string;
  deletedDropletIds: number[];
  attempts: number;
}

export interface ProvisionDoHooks {
  onProgress?: (message: string) => Promise<void>;
  onDropletCreated?: (droplet: { id: number; name: string }) => Promise<void>;
  onDropletDestroyed?: (dropletId: number) => Promise<void>;
}

export interface ProvisionDoDeps {
  generatePassword?: () => string;
  sleep?: (ms: number) => Promise<void>;
  verifySshReady?: (host: string, password: string) => Promise<boolean>;
  checkIpBlocked?: (ip: string) => Promise<IpBlockCheckResult>;
  dropletActiveTimeoutMs?: number;
  dropletPollIntervalMs?: number;
  sshReadyTimeoutMs?: number;
  sshPollIntervalMs?: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function defaultVerifySshReady(host: string, password: string): Promise<boolean> {
  try {
    const out = await execSsh(
      { host, port: 22, username: "root", password },
      "echo READY",
      15_000,
    );
    return out.includes("READY");
  } catch {
    return false;
  }
}

function makeDropletName(orderNumber: string, attempt: number): string {
  const safeBase = orderNumber.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 48);
  return `${safeBase}-try${attempt}`;
}

export async function provisionDoDroplet(
  client: DigitalOceanClient,
  input: ProvisionDoInput,
  hooks: ProvisionDoHooks = {},
  deps: ProvisionDoDeps = {},
): Promise<ProvisionDoResult> {
  const maxAttempts = Math.max(1, Math.min(input.maxBlockedIpRetries ?? 5, 10));
  const sleep = deps.sleep ?? defaultSleep;
  const genPassword = deps.generatePassword ?? generatePassword;
  const verifySsh = deps.verifySshReady ?? defaultVerifySshReady;
  const checkIp = deps.checkIpBlocked ?? ((ip: string) => checkIndonesiaIpBlocked(ip, { port: 22 }));
  const activeTimeoutMs = deps.dropletActiveTimeoutMs ?? 5 * 60_000;
  const activePollMs = deps.dropletPollIntervalMs ?? 5_000;
  const sshTimeoutMs = deps.sshReadyTimeoutMs ?? 5 * 60_000;
  const sshPollMs = deps.sshPollIntervalMs ?? 8_000;

  const deletedDropletIds: number[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const dropletName = makeDropletName(input.orderNumber, attempt);
    const rootPassword = genPassword();
    const userData = buildRootPasswordUserData(rootPassword);

    await hooks.onProgress?.(
      `☁️ Membuat droplet DigitalOcean (percobaan ${attempt}/${maxAttempts})...\nRegion: ${input.region} · Size: ${input.size} · Image: ${input.imageSlug}`,
    );

    const created = await client.createDroplet({
      name: dropletName,
      region: input.region,
      size: input.size,
      image: input.imageSlug,
      userData,
    });
    const dropletId = created.id;
    await hooks.onDropletCreated?.({ id: dropletId, name: dropletName });

    try {
      // 1. Wait for droplet to become active and receive public IPv4
      let droplet: DoDroplet = created;
      const activeDeadline = Date.now() + activeTimeoutMs;
      while (!(droplet.status === "active" && !droplet.locked && droplet.publicIp)) {
        if (Date.now() >= activeDeadline) {
          throw new Error("Droplet DigitalOcean terlalu lama aktif atau belum mendapat IP publik.");
        }
        await sleep(activePollMs);
        droplet = await client.getDroplet(dropletId);
      }

      const publicIp = droplet.publicIp!;
      await hooks.onProgress?.(
        `🌐 Droplet aktif (${publicIp}). Menunggu cloud-init & SSH root password siap...`,
      );

      // 2. Wait for cloud-init root password SSH login to become ready
      let sshReady = false;
      const sshDeadline = Date.now() + sshTimeoutMs;
      while (Date.now() < sshDeadline) {
        if (await verifySsh(publicIp, rootPassword)) {
          sshReady = true;
          break;
        }
        await sleep(sshPollMs);
      }
      if (!sshReady) {
        throw new Error(`SSH root login di droplet ${publicIp} tidak siap dalam batas waktu.`);
      }

      // 3. Check if this DigitalOcean IPv4 is blocked in Indonesia
      await hooks.onProgress?.(`🛡️ Mengecek apakah IP ${publicIp} diblokir di Indonesia...`);
      const blockResult = await checkIp(publicIp);
      if (blockResult.blocked) {
        await hooks.onProgress?.(
          `⚠️ IP ${publicIp} terdeteksi diblokir di Indonesia (${blockResult.reason}). Menghapus droplet dan membuat ulang...`,
        );
        await client.deleteDropletSafe(dropletId);
        deletedDropletIds.push(dropletId);
        await hooks.onDropletDestroyed?.(dropletId);

        if (attempt >= maxAttempts) {
          throw new Error(
            `Gagal mendapatkan IP DigitalOcean yang tidak diblokir di Indonesia setelah ${maxAttempts} kali percobaan. Semua droplet telah dihapus.`,
          );
        }
        continue;
      }

      return {
        dropletId,
        dropletName,
        publicIp,
        rootPassword,
        deletedDropletIds,
        attempts: attempt,
      };
    } catch (error: unknown) {
      // Ensure any droplet created in this attempt is destroyed on error
      if (!deletedDropletIds.includes(dropletId)) {
        await client.deleteDropletSafe(dropletId);
        deletedDropletIds.push(dropletId);
        await hooks.onDropletDestroyed?.(dropletId);
      }
      throw error;
    }
  }

  throw new Error("Gagal membuat droplet DigitalOcean.");
}
