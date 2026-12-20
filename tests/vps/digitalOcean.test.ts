import { describe, expect, it } from "vitest";
import {
  buildRootPasswordUserData,
  filterEligibleLinuxImages,
  filterEligibleRegions,
  filterEligibleSizes,
  formatDoSizeLabel,
  pickBestUbuntuImage,
  type DoImage,
  type DoRegion,
  type DoSize,
} from "../../src/vps/digitalOcean.js";
import { DoTokenVault } from "../../src/vps/doTokenVault.js";

const sampleRegions: DoRegion[] = [
  { slug: "sgp1", name: "Singapore 1", available: true, sizes: ["s-1vcpu-1gb", "s-2vcpu-4gb", "s-4vcpu-8gb"] },
  { slug: "nyc1", name: "New York 1", available: true, sizes: ["s-1vcpu-1gb"] },
  { slug: "ams2", name: "Amsterdam 2", available: false, sizes: ["s-2vcpu-4gb"] },
];

const sampleSizes: DoSize[] = [
  { slug: "s-1vcpu-1gb", available: true, regions: ["sgp1", "nyc1"], memory: 1024, vcpus: 1, disk: 25, priceMonthly: 6 },
  { slug: "s-2vcpu-4gb", available: true, regions: ["sgp1", "ams2"], memory: 4096, vcpus: 2, disk: 80, priceMonthly: 24 },
  { slug: "s-4vcpu-8gb", available: true, regions: ["sgp1"], memory: 8192, vcpus: 4, disk: 160, priceMonthly: 48 },
];

const sampleImages: DoImage[] = [
  { id: 1, slug: "ubuntu-24-04-x64", name: "24.04 (LTS) x64", distribution: "Ubuntu", regions: ["sgp1", "nyc1"], minDiskSize: 15, status: "available" },
  { id: 2, slug: "ubuntu-22-04-x64", name: "22.04 (LTS) x64", distribution: "Ubuntu", regions: ["sgp1"], minDiskSize: 15, status: "available" },
  { id: 3, slug: "debian-12-x64", name: "12 x64", distribution: "Debian", regions: ["sgp1"], minDiskSize: 15, status: "available" },
];

describe("DigitalOcean eligibility helpers", () => {
  it("filters sizes by Windows minimum requirements", () => {
    const eligible = filterEligibleSizes(sampleSizes, sampleRegions[0]!, {
      minCpuCores: 2,
      minRamGB: 4,
      minStorageGB: 50,
    });
    expect(eligible.map((s) => s.slug)).toEqual(["s-2vcpu-4gb", "s-4vcpu-8gb"]);
  });

  it("filters regions based on Windows requirements and Ubuntu availability", () => {
    const regions = filterEligibleRegions(sampleRegions, sampleSizes, sampleImages, "windows", {
      minCpuCores: 2,
      minRamGB: 4,
      minStorageGB: 50,
    });
    expect(regions.map((r) => r.slug)).toEqual(["sgp1"]);
  });

  it("returns all eligible regions and Linux distros for Linux mode", () => {
    const regions = filterEligibleRegions(sampleRegions, sampleSizes, sampleImages, "linux");
    expect(regions.map((r) => r.slug)).toEqual(["nyc1", "sgp1"]);
    const sgpLinux = filterEligibleLinuxImages(sampleImages, "sgp1");
    expect(sgpLinux.map((i) => i.slug)).toEqual(["debian-12-x64", "ubuntu-24-04-x64", "ubuntu-22-04-x64"]);
  });

  it("picks Ubuntu 24.04 LTS first for Windows base droplet", () => {
    const picked = pickBestUbuntuImage(sampleImages, "sgp1");
    expect(picked?.slug).toBe("ubuntu-24-04-x64");
  });

  it("formats size label cleanly", () => {
    expect(formatDoSizeLabel(sampleSizes[1]!)).toBe("2C / 4GB / 80GB · $24/mo");
  });

  it("builds cloud-init root password script safely", () => {
    const script = buildRootPasswordUserData("AbcDef123!@#XYZ9");
    expect(script).toContain("chpasswd");
    expect(script).toContain("PasswordAuthentication yes");
    expect(script).toContain("PermitRootLogin yes");
    expect(script).toContain("systemctl restart ssh || systemctl restart sshd");
  });
});

describe("DoTokenVault (in-memory only)", () => {
  it("stores, promotes, expires, and deletes buyer tokens", () => {
    let now = 1_000_000;
    const vault = new DoTokenVault(60_000, () => now);
    vault.put("111", "draft", "dop_v1_secret", "account:abc");
    expect(vault.get("111", "draft")?.token).toBe("dop_v1_secret");

    expect(vault.promote("111", "draft", "order-1")).toBe(true);
    expect(vault.get("111", "draft")).toBeUndefined();
    expect(vault.get("111", "order-1")?.accountId).toBe("account:abc");

    now += 61_000;
    expect(vault.get("111", "order-1")).toBeUndefined();
  });
});
