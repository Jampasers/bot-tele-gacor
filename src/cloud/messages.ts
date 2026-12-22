import type { CloudOrderRecord, CloudServerRecord } from "../models/Cloud.js";
import { decryptSecret } from "../vps/crypto.js";
import { PROVIDER_LABELS } from "./types.js";

export function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}
export const rupiah = (value: number): string => "Rp" + value.toLocaleString("id-ID");
export const formatDate = (value: Date): string => value.toLocaleString("id-ID", { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" }) + " WIB";
export const formatSpec = (spec: { vcpus: number; memoryMb: number; diskGb: number }): string =>
  `${spec.vcpus} vCPU · ${Number((spec.memoryMb / 1024).toFixed(1))} GB RAM · ${spec.diskGb} GB`;

/** Needs a server loaded with its encrypted passwords. */
export function formatCredentials(server: CloudServerRecord): string {
  const windows = server.osFamily === "windows";
  const encrypted = windows ? server.windowsPasswordEncrypted : server.rootPasswordEncrypted;
  return [
    `🌐 ${windows ? "RDP" : "SSH"}: <code>${server.ip ?? "-"}${windows ? ":3389" : ""}</code>`,
    `👤 Username: <code>${windows ? "administrator" : "root"}</code>`,
    `🔑 Password: <code>${encrypted ? escapeHtml(decryptSecret(encrypted)) : "tidak tersedia"}</code>`,
  ].join("\n");
}

export function formatOrderSummary(order: CloudOrderRecord): string {
  return [
    `🧾 Order: <code>${order.orderNumber}</code>`,
    `☁️ ${PROVIDER_LABELS[order.provider]} · ${formatSpec(order)}`,
    `🖥️ OS: ${escapeHtml(order.osName)}${order.installChrome ? " + Chrome" : ""}`,
    `📍 Region: ${escapeHtml(order.regionName || order.region)}`,
    `⏱️ Durasi: ${order.days} hari`,
    ...(order.warrantyName ? [`🛡️ Garansi: ${escapeHtml(order.warrantyName)}`] : []),
  ].join("\n");
}
