import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validateSshPrivateKey } from "../../src/vps/ssh.js";

describe("SSH private key validation", () => {
  it("accepts unencrypted RSA PEM and OpenSSH Ed25519 private keys", () => {
    const rsa = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const rsaResult = validateSshPrivateKey(rsa.privateKey);
    expect(rsaResult.ok).toBe(true);
    if (rsaResult.ok) {
      expect(rsaResult.encrypted).toBe(false);
      expect(rsaResult.key.endsWith("\n")).toBe(true);
    }

    const dir = mkdtempSync(join(tmpdir(), "sshkey-test-"));
    try {
      const edPath = join(dir, "id_ed25519");
      execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", edPath, "-q"]);
      const edKey = readFileSync(edPath, "utf8");
      const edResult = validateSshPrivateKey(edKey.replace(/\n/g, "\r\n"));
      expect(edResult.ok).toBe(true);
      if (edResult.ok) {
        expect(edResult.encrypted).toBe(false);
        expect(edResult.key).not.toContain("\r");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects passphrase-encrypted OpenSSH private keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "sshkey-enc-"));
    try {
      const edPath = join(dir, "id_ed25519_enc");
      execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "test-passphrase-123", "-f", edPath, "-q"]);
      const encKey = readFileSync(edPath, "utf8");
      const result = validateSshPrivateKey(encKey);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.encrypted).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects public keys and malformed text with clear guidance", () => {
    const pub = validateSshPrivateKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExamplePublicKey user@upcloud");
    expect(pub.ok).toBe(false);
    if (!pub.ok) {
      expect(pub.error).toMatch(/public key/i);
    }

    const garbage = validateSshPrivateKey("not-a-valid-key");
    expect(garbage.ok).toBe(false);
    if (!garbage.ok) {
      expect(garbage.error).toMatch(/PRIVATE KEY/);
    }

    const empty = validateSshPrivateKey("   ");
    expect(empty.ok).toBe(false);
  });
});
