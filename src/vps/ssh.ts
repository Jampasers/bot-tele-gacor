import ssh2 from "ssh2";
import net from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { Client as SshClient, ConnectConfig } from "ssh2";

const { Client, utils: sshUtils } = ssh2;

export interface SshTarget {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

export type SshPrivateKeyValidation =
  | { ok: true; key: string; encrypted: boolean }
  | { ok: false; error: string };

const MAX_PRIVATE_KEY_BYTES = 32_768;

export function validateSshPrivateKey(raw: string): SshPrivateKeyValidation {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return { ok: false, error: "Private key kosong. Kirim isi private key SSH atau upload filenya." };
  }
  if (Buffer.byteLength(normalized, "utf8") > MAX_PRIVATE_KEY_BYTES) {
    return { ok: false, error: "Ukuran private key terlalu besar (maksimal 32 KB)." };
  }
  if (/^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-nistp\d+|sk-ssh-|sk-ecdsa-)\s+/i.test(normalized)) {
    return {
      ok: false,
      error: "Itu adalah public key, bukan private key. Kirim file/teks PRIVATE key (diawali -----BEGIN ... PRIVATE KEY-----).",
    };
  }
  if (!/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(normalized) || !/-----END [A-Z0-9 ]*PRIVATE KEY-----/.test(normalized)) {
    return {
      ok: false,
      error: "Format SSH private key tidak valid. Pastikan diawali -----BEGIN ... PRIVATE KEY----- dan diakhiri -----END ... PRIVATE KEY-----.",
    };
  }
  const key = normalized + "\n";
  const parsed = sshUtils.parseKey(key);
  if (parsed instanceof Error) {
    if (/encrypted|passphrase|no passphrase/i.test(parsed.message)) {
      return { ok: true, key, encrypted: true };
    }
    return {
      ok: false,
      error: "SSH private key tidak dapat dibaca (" + parsed.message + "). Pastikan seluruh isi key ter-copy lengkap tanpa terpotong.",
    };
  }
  return { ok: true, key, encrypted: false };
}

export type SshProgressStage = "tcp_connect" | "ssh_handshake" | "remote_command";
export type SshProgressCallback = (stage: SshProgressStage) => void | Promise<void>;
export type SshOutputCallback = (chunk: string) => void;

/** Nothing answered at all, unlike a refused connection, which proves the address itself is reachable. */
export class SshNoAnswerError extends Error {}

function errorCode(error: unknown): string {
  if (!error || typeof error !== "object" || !("code" in error)) return "";
  return String((error as { code?: unknown }).code ?? "");
}

function describeTcpFailure(error: unknown, target: SshTarget): Error {
  const code = errorCode(error);
  const endpoint = target.host + ":" + target.port;
  if (code === "ECONNREFUSED") {
    return new Error(`Port SSH ${endpoint} menolak koneksi (ECONNREFUSED). Pastikan VPS menyala, sshd aktif, dan port SSH yang dimasukkan benar.`);
  }
  if (code === "ETIMEDOUT") {
    return new SshNoAnswerError(`TCP SSH ke ${endpoint} timeout. Pastikan IP publik benar, VPS menyala, port SSH benar, dan firewall VPS/provider mengizinkan koneksi dari server bot.`);
  }
  if (code === "ENETUNREACH" || code === "EHOSTUNREACH" || code === "EADDRNOTAVAIL") {
    return new Error(`Server bot tidak memiliki jalur jaringan ke ${endpoint} (${code}). Periksa routing atau firewall jaringan server bot.`);
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return new Error(`Hostname VPS tidak dapat di-resolve (${code}). Masukkan IP publik atau hostname yang benar.`);
  }
  return new Error(`Tidak dapat membuka TCP SSH ke ${endpoint}${code ? " (" + code + ")" : ""}. Periksa IP, port, status VPS, dan firewall.`);
}

/** Check TCP separately so a dead/filtered port is not mislabeled as an SSH login failure. */
function assertSshTcpReachable(target: SshTarget): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: target.host, port: target.port });
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(new SshNoAnswerError(
      `TCP SSH ke ${target.host}:${target.port} tidak merespons dalam 7 detik. Periksa IP publik, port SSH, status VPS, dan firewall/provider.`,
    )), 7_000);
    socket.setTimeout(7_000);
    socket.once("connect", () => finish());
    socket.once("timeout", () => finish(new SshNoAnswerError(
      `TCP SSH ke ${target.host}:${target.port} timeout. Periksa IP publik, port SSH, status VPS, dan firewall/provider.`,
    )));
    socket.once("error", (error) => finish(describeTcpFailure(error, target)));
  });
}

function describeSshHandshakeFailure(error: unknown, target: SshTarget): Error {
  const endpoint = target.host + ":" + target.port;
  const code = errorCode(error);
  const rawMessage = error instanceof Error ? error.message : String(error ?? "");
  if (/cannot parse privatekey|bad decrypt|passphrase/i.test(rawMessage)) {
    return new Error(`SSH private key gagal dibaca atau passphrase salah. Periksa kembali private key dan passphrase Anda.`);
  }
  if (error && typeof error === "object" && "level" in error
      && (error as { level?: unknown }).level === "client-authentication") {
    return new Error(
      target.privateKey
        ? `Port SSH ${endpoint} aktif, tetapi autentikasi SSH key ditolak. Pastikan public key sudah terpasang di VPS dan username benar.`
        : `Port SSH ${endpoint} aktif, tetapi autentikasi ditolak. Periksa username/password SSH dan izin login akun.`,
    );
  }
  if (error && typeof error === "object" && "level" in error
      && (error as { level?: unknown }).level === "client-timeout") {
    return new Error(`Port SSH ${endpoint} terbuka, tetapi SSH handshake/login timeout. Periksa kondisi sshd, algoritma SSH yang didukung, dan beban VPS.`);
  }
  if (code === "ECONNRESET" || code === "EPIPE") {
    return new Error(`Port SSH ${endpoint} merespons, tetapi server memutus koneksi saat handshake. Cek sshd dan konfigurasi SSH server.`);
  }
  if (code === "ETIMEDOUT") {
    return new Error(`Port SSH ${endpoint} merespons, tetapi handshake/login SSH timeout. Cek kondisi sshd dan beban VPS.`);
  }
  return new Error(`TCP SSH ${endpoint} terbuka, tetapi sesi SSH gagal dibuat${code ? " (" + code + ")" : ""}. Periksa konfigurasi sshd dan kredensial.`);
}

function connect(target: SshTarget): Promise<SshClient> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    const finishError = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.end();
      reject(error);
    };
    const timer = setTimeout(() => finishError(new Error(
      `TCP SSH ${target.host}:${target.port} is reachable, but SSH handshake/login did not complete within 20 seconds.`,
    )), 20_000);
    client.once("ready", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(client);
    });
    client.once("error", (error) => finishError(describeSshHandshakeFailure(error, target)));
    client.once("end", () => finishError(new Error(
      `SSH server ${target.host}:${target.port} closed the connection before authentication completed.`,
    )));
    client.once("close", () => finishError(new Error(
      `SSH server ${target.host}:${target.port} closed the connection before SSH became ready.`,
    )));
    const keyPath = process.env.VPS_SSH_PRIVATE_KEY_PATH || homedir() + "/.ssh/id_ed25519";
    const auth = target.privateKey
      ? {
          privateKey: target.privateKey,
          ...(target.passphrase ? { passphrase: target.passphrase } : {}),
        }
      : target.password
        ? { password: target.password }
        : existsSync(keyPath)
          ? { privateKey: readFileSync(keyPath) }
          : {};
    const config: ConnectConfig = {
      host: target.host,
      port: target.port,
      username: target.username,
      ...auth,
      readyTimeout: 20_000,
      keepaliveInterval: 10_000,
      keepaliveCountMax: 3,
    };
    try {
      client.connect(config);
    } catch (error) {
      finishError(describeSshHandshakeFailure(error, target));
    }
  });
}

export function getRemoteCommandExitCode(message: string): number | undefined {
  const match = message.match(/^Remote command failed with exit code ([0-9]+)[.]/m);
  if (!match) return undefined;
  const code = Number(match[1]);
  return Number.isSafeInteger(code) ? code : undefined;
}

export function formatRemoteCommandFailure(code: number | null, output: string): string {
  const status = code === null ? "unknown" : String(code);
  const details = output.trim().slice(-6000);
  return "Remote command failed with exit code " + status + "." + (details ? String.fromCharCode(10) + details : "");
}

export async function execSsh(
  target: SshTarget,
  command: string,
  timeoutMs = 120_000,
  onStage?: SshProgressCallback,
  onOutput?: SshOutputCallback,
  stdin?: string,
): Promise<string> {
  // One bounded TCP probe, then one SSH attempt. Never retry the same VPS here.
  await onStage?.("tcp_connect");
  await assertSshTcpReachable(target);
  await onStage?.("ssh_handshake");
  const client = await connect(target);
  try {
    return await new Promise<string>((resolve, reject) => {
      let output = "";
      let settled = false;
      const finish = (error?: Error, value?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.end();
        if (error) reject(error);
        else resolve(value ?? "");
      };
      const diagnostic = (): string => {
        const safe = output.trim().slice(-2500);
        return safe ? "\\nLast remote output:\\n" + safe : "";
      };
      const timer = setTimeout(() => finish(new Error(
        `SSH remote command timed out after ${Math.round(timeoutMs / 1000)} seconds.` + diagnostic(),
      )), timeoutMs);
      client.exec(command, (error, stream) => {
        if (error) {
          finish(new Error("SSH could not open a remote command channel: " + error.message + diagnostic()));
          return;
        }
        // Report this stage only after the server has accepted the exec channel.
        // Previously it was emitted before client.exec(), which made 8% look
        // like hardware probing had started when it had not.
        void Promise.resolve(onStage?.("remote_command")).catch(() => undefined);
        const collectOutput = (chunk: Buffer): void => {
          const value = chunk.toString("utf8");
          output = (output + value).slice(-65_536);
          try {
            onOutput?.(value);
          } catch {
            // Diagnostics must never interrupt or abort the remote command.
          }
        };
        stream.on("data", collectOutput);
        stream.stderr.on("data", collectOutput);
        stream.once("error", (streamError: Error) => finish(new Error(streamError.message + diagnostic())));
        stream.once("close", (code: number | null) => {
          if (code !== 0) finish(new Error(formatRemoteCommandFailure(code, output)));
          else finish(undefined, output.trim());
        });
        // Match bot-tele's proven SSH flow: run "bash -s" and feed the complete
        // installer script through the SSH channel stdin, not in the exec argument.
        if (stdin !== undefined) stream.end(stdin);
        else stream.end();
      });
    });
  } finally {
    client.end();
  }
}

export async function testSsh(target: SshTarget): Promise<void> {
  await execSsh(target, "printf 'SSH_OK\\n'");
}
