import { Client } from "ssh2";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { ConnectConfig } from "ssh2";

export interface SshTarget {
  host: string;
  port: number;
  username: string;
  password?: string;
}

function connect(target: SshTarget): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    const timer = setTimeout(() => {
      client.end();
      reject(new Error("SSH connection timeout"));
    }, 15_000);
    client.once("ready", () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    const keyPath = process.env.VPS_SSH_PRIVATE_KEY_PATH || homedir() + "/.ssh/id_ed25519";
    const auth = target.password
      ? { password: target.password }
      : existsSync(keyPath)
        ? { privateKey: readFileSync(keyPath) }
        : {};
    const config: ConnectConfig = {
      host: target.host,
      port: target.port,
      username: target.username,
      ...auth,
      readyTimeout: 15_000,
      keepaliveInterval: 10_000,
      keepaliveCountMax: 3,
    };
    client.connect(config);
  });
}

export async function execSsh(target: SshTarget, command: string, timeoutMs = 120_000): Promise<string> {
  const client = await connect(target);
  try {
    return await new Promise<string>((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => {
        client.end();
        reject(new Error("SSH command timeout"));
      }, timeoutMs);
      client.exec(command, (error, stream) => {
        if (error) {
          clearTimeout(timer);
          reject(error);
          return;
        }
        stream.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
        stream.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
        stream.on("close", (code: number) => {
          clearTimeout(timer);
          client.end();
          if (code !== 0) reject(new Error(output.trim() || "Remote command failed"));
          else resolve(output.trim());
        });
      });
    });
  } finally {
    client.end();
  }
}

export async function testSsh(target: SshTarget): Promise<void> {
  await execSsh(target, "printf 'SSH_OK\\n'");
}
