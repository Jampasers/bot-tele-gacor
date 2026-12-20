# Jual VPS/RDP DO & Linode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Buyer membeli VPS/RDP yang dibuat otomatis di akun DO/Linode owner, dengan masa aktif, garansi, dan pemantauan limit/traffic.

**Architecture:** Modul `src/cloud/` berisi klien provider, aturan murni, dan layanan order. Dua queue BullMQ menjalankan penyediaan (lama) dan operasi (klaim, hapus, pantau) secara terpisah. Semua state ada di MongoDB sehingga job bisa dilanjutkan setelah restart.

**Tech Stack:** TypeScript ESM, grammY, Mongoose, BullMQ, ssh2, Vitest. Tanpa dependency runtime baru.

**Spec:** `docs/superpowers/specs/2026-12-20-jual-vps-rdp-do-linode-design.md`

**Eksekusi:** Native. Owner sudah menyetujui desain lanjutan di muka.

## Global Constraints

- Perilaku VPS Installer lama tidak berubah.
- Key dan password disimpan lewat `encryptSecret`, `select: false`, dan tidak pernah masuk log, error, atau audit.
- Uang selalu integer Rupiah. Charge, refund, dan settlement memakai transaksi MongoDB.
- Masa aktif mulai saat server siap. Pengganti garansi memakai `expiresAt` dan `warrantyUntil` order awal.
- Server hanya dihapus jika ID, akun, dan nama cocok.
- Linode Windows tetap tertutup.
- Tidak ada pemanggilan API berbayar, push, atau deploy tanpa izin owner.

## Review Focus

- Create timeout padahal server jadi: cari menurut nama, jangan create ulang (Task 2, 5).
- Tombol bayar/klaim dipencet dua kali: satu charge, satu klaim (Task 4, 6).
- Pembayaran QRIS masuk saat slot sudah habis: refund ke saldo sekali (Task 4, 5).
- Masa aktif habis saat penggantian berjalan: semua server terhapus, order tidak hidup lagi (Task 5, 6).
- Gangguan jaringan bot: klaim tidak boleh menghasilkan VPS baru (Task 3, 6).

---

### Task 1: Aturan murni

**Files:** Create `src/cloud/types.ts`, `src/cloud/rules.ts`; Test `tests/cloud/rules.test.ts`

**Interfaces – Produces:**
- `CloudProviderName`, `CloudProvider`, `CloudProviderError(kind, uncertain)`, `CloudServerInfo`
- `activationDates(readyAt, days, warrantyDays): { expiresAt, warrantyUntil }`
- `dueReminder(now, readyAt, expiresAt, sent): "3d" | "1d" | "3h" | null`
- `decideWarranty(input): "REJECT" | "POWER_ON" | "REBOOT" | "OFFER" | "RECOVERED" | "UNDECIDED"`
- `canClaim(input): { ok: true } | { ok: false; reason }`
- `integrateMbps(points, maxGapSeconds): bytes`
- `planSupportsImage(plan, image)`, `parsePriceInput(text)`

- [ ] Tes: 30 hari + ganti di hari ke-3 menyisakan 27 hari; setiap baris tabel keputusan garansi; klaim tepat di batas garansi; batas klaim; pengingat tidak dobel dan tidak muncul untuk durasi 1 hari; traffic 8 Mbps selama 60 detik = 60 MB; harga `7:50000:3` sah dan garansi > durasi ditolak.
- [ ] Jalankan `pnpm vitest run tests/cloud/rules.test.ts`: gagal, implementasi, lalu lulus. Commit.

### Task 2: Klien provider

**Files:** Create `src/cloud/http.ts`, `src/cloud/providers/digitalocean.ts`, `src/cloud/providers/linode.ts`, `src/cloud/providers/index.ts`; Test `tests/cloud/providers.test.ts`

**Interfaces – Produces:** `createProvider(name, token, fetchImpl?): CloudProvider` dengan `account, sizes, regions, listServers, findServerByName, getServer, createServer, powerOn, reboot, deleteServer, accountTraffic, serverTraffic`.

- [ ] Tes dengan HTTP palsu: parsing sukses kedua provider; 401/403/429; 404 pada `getServer` menjadi `null`; 404 pada `deleteServer` dianggap selesai; timeout/5xx saat create menjadi `uncertain: true`; 422 menjadi pasti gagal; token tidak muncul di error; pagination.
- [ ] Gagal, implementasi, lulus, commit.

### Task 3: Model dan akun

**Files:** Create `src/models/Cloud.ts`, `src/cloud/credentials.ts`, `src/cloud/reachability.ts`; Modify `src/database/models/index.ts`; Test `tests/cloud/credentials.test.ts`

**Interfaces – Produces:** `addCredential`, `refreshCredential`, `providerFor(credentialId)`, `reserveSlot(provider, serverName, excludeIds?)`, `releaseSlot(credentialId, serverName)`, `probeServer(ip, port): "open" | "closed" | "bot_offline"`.

- [ ] Slot: `limit - server di luar reservasi - jumlah reservasi`, dipesan lewat satu `findOneAndUpdate` bersyarat. Satu dokumen per akun provider; menambah key untuk akun yang sama mengganti key lama.
- [ ] Tes: perhitungan slot, prioritas, akun terkunci dilewati. Commit.

### Task 4: Order dan pembayaran

**Files:** Create `src/cloud/orders.ts`; Modify `src/modules/payments/apply-settlement.ts`, `src/workers/processors/payments.ts`, `src/database/models/index.ts`; Test `tests/cloud/orders.test.ts`

**Interfaces – Produces:** `createBalanceOrder(draft)`, `createQrisOrder(draft, gateway)`, `refundCloudOrder(orderId, reason): boolean`, `applyCloudSettlement(input)`.

- [ ] Tes: idempotency key mencegah charge dobel; saldo kurang; refund hanya sekali; settlement membuat order `PAID` dan satu server `QUEUED`. Commit.

### Task 5: Penyediaan dan masa aktif

**Files:** Create `src/cloud/provision.ts`, `src/cloud/cleanup.ts`, `src/workers/processors/cloud.ts`; Modify `src/vps/installer.ts` (opsi `windowsPassword`), `src/models/VpsInstallOrder.ts` (`source`), `src/workers/queues/index.ts`, `src/index.ts`; Test `tests/cloud/provision.test.ts`

**Interfaces – Produces:** `provisionServer(serverId, deps)`, `destroyServer(serverId, deps)`, `sweepCloud(deps)`.

- [ ] Tes: create tidak jelas lalu server ditemukan; gagal pasti menghapus server dan refund; restart setelah reboot hanya menunggu RDP; nama tidak cocok menolak hapus; order habis menghapus semua server. Commit.

### Task 6: Garansi

**Files:** Create `src/cloud/warranty.ts`; Test `tests/cloud/warranty.test.ts`

**Interfaces – Produces:** `openClaim(orderId, telegramId)`, `runClaim(claimId, deps)`, `acceptReplacement(claimId, choice)`, `resolveClaimByAdmin(claimId, decision)`.

- [ ] Tes: klaim dobel ditolak; bot offline menjadi `NEEDS_ADMIN`; pulih tidak mengurangi jatah; pengganti siap menghapus server lama dan mempertahankan `expiresAt`. Commit.

### Task 7: Pemantauan

**Files:** Create `src/cloud/monitor.ts`; Test `tests/cloud/monitor.test.ts`

- [ ] Sampel traffic ditambahkan sejak sampel terakhir (DO) atau diganti nilai bulan berjalan (Linode). Peringatan pada slot ≤ 2 dan pool ≥ 80%, tidak diulang selama kondisinya sama. Commit.

### Task 8: Menu buyer dan admin

**Files:** Create `src/plugins/cloud/index.ts`, `src/plugins/cloudadmin/index.ts`; Modify `src/bot/bot.ts`, `src/bot/keyboards.ts`, `src/modules/admin/panel.ts`; Test `tests/cloud/ui.test.ts`

- [ ] Tes: callback data ≤ 64 byte; kredensial hanya untuk pemilik; spek tanpa harga tidak tampil; Linode Windows tidak ditawarkan. Commit.

### Task 9: Verifikasi akhir

- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`; review diff untuk kebocoran key, pembayaran dobel, dan penghapusan server yang salah.
