import { describe, expect, it } from "vitest";
import { activationDates, canClaim, decideWarranty, dueReminder, freeSlots, integrateMbps, parsePriceInput, planSupportsImage } from "../../src/cloud/rules.js";

const DAY = 86_400_000;
const start = new Date("2026-12-01T00:00:00Z");
const at = (days: number): Date => new Date(start.getTime() + days * DAY);

describe("cloud active period", () => {
  it("leaves 27 days for a replacement made on day 3 of 30", () => {
    const { expiresAt, warrantyUntil } = activationDates(start, 30, 7);
    expect((expiresAt.getTime() - at(3).getTime()) / DAY).toBe(27);
    expect((warrantyUntil!.getTime() - at(3).getTime()) / DAY).toBe(4);
  });

  it("has no warranty date when warranty is zero", () => {
    expect(activationDates(start, 1, 0).warrantyUntil).toBeNull();
  });

  it("sends each applicable reminder once", () => {
    expect(dueReminder(at(26), start, at(30), [])).toBeNull();
    expect(dueReminder(at(27.5), start, at(30), [])).toBe("3d");
    expect(dueReminder(at(27.5), start, at(30), ["3d"])).toBeNull();
    expect(dueReminder(at(29.5), start, at(30), ["3d"])).toBe("1d");
    expect(dueReminder(at(29.9), start, at(30), ["3d", "1d"])).toBe("3h");
    expect(dueReminder(at(31), start, at(30), [])).toBeNull();
  });

  it("only sends the 3-hour reminder for a one-day VPS", () => {
    expect(dueReminder(at(0.1), start, at(1), [])).toBeNull();
    expect(dueReminder(at(0.9), start, at(1), [])).toBe("3h");
  });
});

describe("warranty decision", () => {
  it.each([
    ["open", "running", false, "REJECT"],
    ["open", "running", true, "RECOVERED"],
    ["open", "off", false, "UNDECIDED"],
    ["closed", "off", false, "POWER_ON"],
    ["closed", "running", false, "REBOOT"],
    ["closed", "running", true, "OFFER"],
    ["closed", "off", true, "OFFER"],
    ["closed", "missing", false, "OFFER"],
    ["closed", "account_locked", false, "OFFER"],
    ["closed", "unknown", true, "UNDECIDED"],
    ["bot_offline", "running", true, "UNDECIDED"],
    ["bot_offline", "missing", false, "UNDECIDED"],
  ] as const)("access %s + provider %s (recovery tried: %s) = %s", (access, provider, recoveryTried, expected) => {
    expect(decideWarranty({ access, provider, recoveryTried })).toBe(expected);
  });

  it("accepts a claim up to the exact end of the warranty and not after", () => {
    const base = { status: "ACTIVE", warrantyUntil: at(7), replacements: 0, maxClaims: 1 };
    expect(canClaim({ ...base, now: at(7) }).ok).toBe(true);
    expect(canClaim({ ...base, now: new Date(at(7).getTime() + 1) }).ok).toBe(false);
  });

  it("enforces max claims, cooldown, active status and warranty presence", () => {
    const base = { now: at(3), status: "ACTIVE", warrantyUntil: at(7), replacements: 0, maxClaims: 1 };
    expect(canClaim({ ...base, replacements: 1 }).ok).toBe(false);
    expect(canClaim({ ...base, replacements: 1, maxClaims: 2 }).ok).toBe(true);
    expect(canClaim({ ...base, lastClaimAt: new Date(at(3).getTime() - 60_000) }).ok).toBe(false);
    expect(canClaim({ ...base, status: "DELETING" }).ok).toBe(false);
    expect(canClaim({ ...base, warrantyUntil: null }).ok).toBe(false);
  });
});

describe("cloud calculations", () => {
  it("turns 8 Mbps over 60 seconds into 60 MB", () => {
    expect(integrateMbps([[0, 8], [60, 8]])).toBe(60_000_000);
  });

  it("ignores gaps and broken samples instead of inventing traffic", () => {
    expect(integrateMbps([[0, 8], [5000, 8]])).toBe(0);
    expect(integrateMbps([[0, Number.NaN], [60, 8]])).toBe(0);
    expect(integrateMbps([])).toBe(0);
  });

  it("checks Windows requirements against the plan", () => {
    const image = { minStorageGB: 32, minRamGB: 2, minCpuCores: 1, architecture: "x64" };
    expect(planSupportsImage({ vcpus: 1, memoryMb: 2048, diskGb: 50 }, image)).toBe(true);
    expect(planSupportsImage({ vcpus: 1, memoryMb: 1024, diskGb: 50 }, image)).toBe(false);
    expect(planSupportsImage({ vcpus: 1, memoryMb: 2048, diskGb: 64 }, { ...image, minStorageGB: 64 })).toBe(false);
  });

  it("parses prices and rejects unsafe input", () => {
    expect(parsePriceInput("30:150000:7\n7:50000:3, 1:10000")).toEqual({ ok: true, prices: [
      { days: 1, price: 10000, warrantyDays: 0 }, { days: 7, price: 50000, warrantyDays: 3 }, { days: 30, price: 150000, warrantyDays: 7 },
    ] });
    for (const bad of ["", "7:50000:8", "0:1000", "7:0", "7:1.5", "7:1000,7:2000", "abc"]) expect(parsePriceInput(bad).ok).toBe(false);
  });

  it("computes free slots and keeps an unknown limit unknown", () => {
    expect(freeSlots(25, 5, 2)).toBe(18);
    expect(freeSlots(2, 5, 0)).toBe(0);
    expect(freeSlots(null, 5, 0)).toBeNull();
  });
});
