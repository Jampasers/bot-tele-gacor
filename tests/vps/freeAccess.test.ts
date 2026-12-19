import { describe, expect, it } from "vitest";
import {
  formatFreeAccessExpiry,
  isFreeAccessActive,
  parseFreeAccessDuration,
} from "../../src/vps/freeAccess.js";

describe("VPS free access helpers", () => {
  const fixedNow = new Date("2026-12-19T10:00:00.000Z");

  it("parses permanent and timed duration formats", () => {
    const perm = parseFreeAccessDuration("selamanya", fixedNow);
    expect(perm).toEqual({ ok: true, expiresAt: null, label: "Selamanya (Permanen)" });

    expect(parseFreeAccessDuration("forever", fixedNow)).toEqual({ ok: true, expiresAt: null, label: "Selamanya (Permanen)" });
    expect(parseFreeAccessDuration("0", fixedNow)).toEqual({ ok: true, expiresAt: null, label: "Selamanya (Permanen)" });

    const hours = parseFreeAccessDuration("12h", fixedNow);
    expect(hours.ok).toBe(true);
    if (hours.ok) {
      expect(hours.expiresAt?.getTime()).toBe(fixedNow.getTime() + 12 * 3_600_000);
      expect(hours.label).toBe("12 jam");
    }

    const days = parseFreeAccessDuration("7d", fixedNow);
    expect(days.ok).toBe(true);
    if (days.ok) {
      expect(days.expiresAt?.getTime()).toBe(fixedNow.getTime() + 7 * 86_400_000);
      expect(days.label).toBe("7 hari");
    }

    const plainDays = parseFreeAccessDuration("3", fixedNow);
    expect(plainDays.ok).toBe(true);
    if (plainDays.ok) {
      expect(plainDays.expiresAt?.getTime()).toBe(fixedNow.getTime() + 3 * 86_400_000);
    }

    const months = parseFreeAccessDuration("1mo", fixedNow);
    expect(months.ok).toBe(true);
    if (months.ok) {
      expect(months.expiresAt?.getTime()).toBe(fixedNow.getTime() + 30 * 86_400_000);
      expect(months.label).toBe("1 bulan");
    }

    expect(parseFreeAccessDuration("abc", fixedNow).ok).toBe(false);
    expect(parseFreeAccessDuration("", fixedNow).ok).toBe(false);
  });

  it("accurately checks active, expired, revoked, and permanent grants", () => {
    expect(isFreeAccessActive({ isActive: true, expiresAt: null }, fixedNow)).toBe(true);
    expect(isFreeAccessActive({ isActive: false, expiresAt: null }, fixedNow)).toBe(false);
    expect(isFreeAccessActive({ isActive: true, expiresAt: new Date(fixedNow.getTime() + 60_000) }, fixedNow)).toBe(true);
    expect(isFreeAccessActive({ isActive: true, expiresAt: new Date(fixedNow.getTime() - 1_000) }, fixedNow)).toBe(false);
    expect(isFreeAccessActive(null, fixedNow)).toBe(false);
  });

  it("formats expiry labels clearly", () => {
    expect(formatFreeAccessExpiry(null, fixedNow)).toBe("Selamanya (Permanen)");
    const twoDaysLater = new Date(fixedNow.getTime() + 2 * 86_400_000 + 3 * 3_600_000);
    expect(formatFreeAccessExpiry(twoDaysLater, fixedNow)).toContain("2 hari 3 jam lagi");
  });
});
