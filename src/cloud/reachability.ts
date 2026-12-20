import { createConnection } from "node:net";
import type { Reachability } from "./rules.js";

const RDP_REQUEST = Buffer.from("030000130ee000000000000100080003000000", "hex");

/** Optionally requires the service itself to answer: an open port can hide a hung server. */
export function tcpAnswers(host: string, port: number, options: { send?: Buffer; expect?: (data: Buffer) => boolean; timeoutMs?: number } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const finish = (value: boolean): void => { clearTimeout(timer); socket.destroy(); resolve(value); };
    const timer = setTimeout(() => finish(false), options.timeoutMs ?? 8_000);
    socket.on("error", () => finish(false));
    socket.once("close", () => finish(false));
    socket.once("connect", () => {
      if (options.send) socket.write(options.send);
      if (!options.expect) finish(true);
    });
    socket.once("data", (data: Buffer) => finish(options.expect?.(data) ?? true));
  });
}

export async function probeServer(ip: string, family: "linux" | "windows"): Promise<Reachability> {
  const open = family === "windows"
    ? await tcpAnswers(ip, 3389, { send: RDP_REQUEST, expect: (data) => data[0] === 0x03 })
    : await tcpAnswers(ip, 22, { expect: (data) => data.toString("latin1").startsWith("SSH-") });
  if (open) return "open";
  const controls = await Promise.all([tcpAnswers("1.1.1.1", 443), tcpAnswers("8.8.8.8", 443)]);
  return controls.some(Boolean) ? "closed" : "bot_offline";
}
