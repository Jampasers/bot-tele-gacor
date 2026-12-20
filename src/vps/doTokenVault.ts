/**
 * Ephemeral in-memory vault for buyer-supplied DigitalOcean API tokens.
 * Tokens are NEVER persisted to MongoDB, Redis, session storage, or logs.
 * Entries expire automatically after TTL and are explicitly deleted as soon as
 * droplet provisioning/installation finishes, fails, or is cancelled.
 */
export interface DoTokenEntry {
  token: string;
  accountId: string;
  expiresAt: number;
}

export class DoTokenVault {
  readonly #entries = new Map<string, DoTokenEntry>();

  constructor(
    private readonly ttlMs = 2 * 60 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  private key(telegramId: string, scope: string): string {
    return `${telegramId}:${scope}`;
  }

  put(telegramId: string, scope: string, token: string, accountId: string): void {
    this.sweep();
    if (this.#entries.size >= 1000) {
      throw new Error("Sesi token sementara penuh; coba kembali beberapa saat lagi.");
    }
    this.#entries.set(this.key(telegramId, scope), {
      token: token.trim(),
      accountId,
      expiresAt: this.now() + this.ttlMs,
    });
  }

  get(telegramId: string, scope: string): { token: string; accountId: string } | undefined {
    this.sweep();
    const entry = this.#entries.get(this.key(telegramId, scope));
    if (!entry) return undefined;
    return { token: entry.token, accountId: entry.accountId };
  }

  promote(telegramId: string, fromScope: string, toScope: string): boolean {
    const existing = this.get(telegramId, fromScope);
    if (!existing) return false;
    this.put(telegramId, toScope, existing.token, existing.accountId);
    this.delete(telegramId, fromScope);
    return true;
  }

  delete(telegramId: string, scope: string): void {
    this.#entries.delete(this.key(telegramId, scope));
  }

  sweep(): void {
    const current = this.now();
    for (const [k, entry] of this.#entries) {
      if (entry.expiresAt <= current) {
        this.#entries.delete(k);
      }
    }
  }

  clear(): void {
    this.#entries.clear();
  }

  size(): number {
    this.sweep();
    return this.#entries.size;
  }
}

export const doTokenVault = new DoTokenVault();
