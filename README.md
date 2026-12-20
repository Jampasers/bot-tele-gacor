# bot-tele-gacor

Telegram Digital Store Bot dengan QRIS/GoBiz payment, Topup Saldo, VPS Installer, Cloud VPS/RDP (DigitalOcean & Linode), dan GPT Auto API.

## Quick Install (Copy-Paste di VPS Ubuntu/Debian)

Jalankan satu perintah berikut di terminal VPS (root atau user dengan `sudo`):

```bash
curl -fsSL https://raw.githubusercontent.com/Jampasers/bot-tele-gacor/main/install.sh | bash
```

Yang dilakukan installer secara otomatis:
- Install dependensi sistem & library Chromium untuk fitur receipt (Puppeteer)
- Install **Node.js 22 LTS** dan **pnpm**
- Clone / update repository ke `/opt/bot-tele-gacor`
- `pnpm install` + install Chromium Puppeteer + `pnpm build`
- Wizard interaktif pembuatan `.env` (dengan opsi install **Redis lokal** otomatis & auto-generate `VPS_CREDENTIAL_SECRET`)
- Membuat systemd service (`bot-tele-gacor`) agar bot otomatis jalan di background & auto-restart saat reboot
- Memasang perintah manajemen `bot-tele-gacor`

### Opsi Kustomisasi Installer

```bash
# Contoh: install ke folder lain atau branch tertentu
curl -fsSL https://raw.githubusercontent.com/Jampasers/bot-tele-gacor/main/install.sh | INSTALL_DIR=/srv/bot BRANCH=main bash
```

---

## Perintah Manajemen Bot

Setelah instalasi selesai, kelola bot cukup dengan perintah berikut:

```bash
bot-tele-gacor status     # Cek status service bot
bot-tele-gacor logs       # Lihat log realtime (Ctrl+C untuk keluar)
bot-tele-gacor restart    # Restart bot
bot-tele-gacor start      # Jalankan bot
bot-tele-gacor stop       # Hentikan bot
bot-tele-gacor env        # Edit file .env
bot-tele-gacor update     # Git pull, pnpm install, build ulang, dan restart
bot-tele-gacor uninstall  # Hapus systemd service (dan opsional folder bot)
```

---

## Persiapan Sebelum Install

Siapkan data berikut agar wizard `.env` tinggal paste:
1. **`BOT_TOKEN`** — Token bot Telegram dari `@BotFather`
2. **`MONGODB_URI`** — Connection string MongoDB Atlas / MongoDB replica set (tanpa nama DB)
3. **`ADMIN_TELEGRAM_IDS`** — ID Telegram admin (pisah koma jika lebih dari 1) untuk akses `/panel`
4. **Redis** — Bisa langsung pilih **Redis lokal otomatis** di installer, atau pakai URL Upstash (`rediss://...`)
5. **GoBiz / QRIS** *(opsional saat install)* — Bisa diisi saat wizard atau diatur langsung dari Telegram lewat `/panel`

---

## Instalasi Manual / Development

```bash
git clone https://github.com/Jampasers/bot-tele-gacor.git
cd bot-tele-gacor
cp .env.example .env
# Edit .env sesuai konfigurasi
pnpm install
pnpm build
pnpm start
```

Untuk menjalankan MongoDB (replica set) + Redis lokal dengan Docker:

```bash
docker compose up -d
```
