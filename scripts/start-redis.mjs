import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import "dotenv/config";

const CONTAINER_NAME = "bot-tele-redis";

function parseRedisTarget() {
  const raw = process.env.REDIS_URL?.trim();
  if (!raw) return { host: "127.0.0.1", port: 6379, isLocal: true };
  try {
    const normalized = raw.startsWith("//") ? `rediss:${raw}` : raw;
    const url = new URL(normalized);
    const host = url.hostname || "127.0.0.1";
    const port = Number(url.port || "6379");
    const isLocal = ["127.0.0.1", "localhost", "::1"].includes(host.toLowerCase());
    return { host, port, isLocal };
  } catch {
    return { host: "127.0.0.1", port: 6379, isLocal: true };
  }
}

function checkPort(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function waitForRedis(host, port, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await checkPort(host, port, 1000)) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

function runSync(cmd, args) {
  return spawnSync(cmd, args, { encoding: "utf8", windowsHide: true });
}

function findLocalRedisBinary() {
  const isWin = process.platform === "win32";
  if (isWin) {
    for (const candidate of ["redis-server.exe", "memurai.exe"]) {
      const probe = runSync("where", [candidate]);
      if (probe.status === 0 && probe.stdout.trim()) {
        return probe.stdout.trim().split(/\r?\n/)[0];
      }
    }
    const commonPaths = [
      "C:\\Program Files\\Redis\\redis-server.exe",
      "C:\\Program Files\\Memurai\\memurai.exe",
      ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, "Programs", "Redis", "redis-server.exe")] : []),
    ];
    for (const p of commonPaths) {
      if (existsSync(p)) return p;
    }
    return null;
  }

  for (const candidate of ["redis-server", "valkey-server"]) {
    const probe = runSync("which", [candidate]);
    if (probe.status === 0 && probe.stdout.trim()) {
      return probe.stdout.trim().split(/\r?\n/)[0];
    }
  }
  return null;
}

async function tryStartWindowsService(host, port) {
  if (process.platform !== "win32") return false;
  for (const svc of ["Redis", "Memurai"]) {
    const res = runSync("net", ["start", svc]);
    if (res.status === 0 || /already been started|sudah dimulai/i.test(res.stderr + res.stdout)) {
      console.log(`🔄 Menyalakan Windows service ${svc}...`);
      if (await waitForRedis(host, port, 5000)) return true;
    }
  }
  return false;
}

async function tryStartLocalBinary(host, port) {
  const bin = findLocalRedisBinary();
  if (!bin) return false;
  console.log(`🔄 Menyalakan Redis lokal (${bin}) di port ${port}...`);
  const args = process.platform === "win32"
    ? ["--port", String(port)]
    : ["--port", String(port), "--daemonize", "yes"];
  const child = spawn(bin, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
  return waitForRedis(host, port, 8000);
}

async function tryStartDocker(host, port) {
  const info = runSync("docker", ["info"]);
  if (info.status !== 0) return false;

  const inspect = runSync("docker", ["ps", "-a", "--filter", `name=^/${CONTAINER_NAME}$`, "--format", "{{.Names}}"]);
  if (inspect.status === 0 && inspect.stdout.trim() === CONTAINER_NAME) {
    console.log(`🐳 Menyalakan container Docker "${CONTAINER_NAME}"...`);
    const started = runSync("docker", ["start", CONTAINER_NAME]);
    if (started.status === 0 && await waitForRedis(host, port, 10_000)) return true;
  } else {
    console.log(`🐳 Membuat & menyalakan container Redis Docker "${CONTAINER_NAME}" di port ${port}...`);
    const created = runSync("docker", [
      "run", "-d",
      "--name", CONTAINER_NAME,
      "-p", `${port}:6379`,
      "--restart", "unless-stopped",
      "redis:7-alpine",
    ]);
    if (created.status === 0 && await waitForRedis(host, port, 15_000)) return true;
  }
  return false;
}

async function tryStartWsl(host, port) {
  if (process.platform !== "win32") return false;
  const check = runSync("wsl", ["-e", "sh", "-c", "command -v redis-server >/dev/null 2>&1"]);
  if (check.status !== 0) return false;
  console.log("🐧 Menyalakan redis-server via WSL...");
  runSync("wsl", ["-u", "root", "-e", "sh", "-c", `service redis-server start || redis-server --port ${port} --daemonize yes`]);
  return waitForRedis(host, port, 8000);
}

async function main() {
  const { host, port, isLocal } = parseRedisTarget();

  if (await checkPort(host, port)) {
    console.log(`✅ Redis sudah aktif di ${host}:${port}`);
    return;
  }

  if (!isLocal) {
    console.error(`❌ Tidak bisa konek ke Redis remote ${host}:${port}. Cek REDIS_URL di .env dan koneksi internet.`);
    process.exit(1);
  }

  const started =
    (await tryStartWindowsService(host, port)) ||
    (await tryStartLocalBinary(host, port)) ||
    (await tryStartDocker(host, port)) ||
    (await tryStartWsl(host, port));

  if (started) {
    console.log(`✅ Redis berhasil dinyalakan di ${host}:${port}`);
    return;
  }

  console.error(
    [
      `❌ Gagal menyalakan Redis otomatis di ${host}:${port}.`,
      "",
      "Pilih salah satu cara di Windows:",
      "1. Install Memurai (Redis native Windows): https://www.memurai.com/get-memurai",
      "   atau via winget: winget install Redis.Redis",
      "2. Atau jalankan Docker Desktop lalu jalankan ulang: pnpm redis",
      "3. Atau pakai Redis gratis (Upstash/Redis Cloud) dan isi REDIS_URL di .env.",
    ].join("\n"),
  );
  process.exit(1);
}

main().catch((err) => {
  console.error("❌ Error saat menyalakan Redis:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
