# Desain: Jual VPS/RDP DigitalOcean & Linode

Status: disetujui owner 2026-12-20. Basis kode: `main` @ `5314bca`.

## Tujuan

Owner menjual VPS/RDP langsung dari bot. Buyer memilih spek, membayar, lalu server dibuat otomatis di akun DO/Linode milik owner.
Beda dengan VPS Installer sekarang: buyer tidak perlu punya VPS sendiri. VPS Installer lama tetap ada dan perilakunya tidak berubah.

## Keputusan owner

- API key DO/Linode diisi lewat Admin Panel.
- Spek dan harga jual diatur admin.
- Masa aktif diatur per produk (misalnya 1/7/30 hari). Tidak ada perpanjangan.
- Admin bisa memantau sisa limit DO/Linode dan, sejauh API mengizinkan, traffic tiap VPS.
- Ada garansi: selama masa garansi, VPS yang terbukti tidak bisa diakses dapat diganti VPS baru. Bot wajib mengecek akses dan status di DO/Linode dulu. Masa aktif total tidak bertambah (beli 30 hari, rusak di hari ke-3, pengganti aktif 27 hari).

## Di luar cakupan

Perpanjangan, upgrade spek, snapshot/backup, ganti OS setelah jadi, keranjang, promo, free akses, pembatasan traffic otomatis.

## Pendekatan

| Opsi | Kelebihan | Kekurangan |
|---|---|---|
| **A. Modul baru, installer Windows dipakai ulang (rekomendasi)** | Siklus hidup server terpisah jelas; installer lama aman | Ada model dan worker baru |
| B. Tempel ke produk "Create by Order" | Katalog dan keranjang sudah ada | Produk itu tidak mengenal region, OS, masa aktif, atau penghapusan server |
| C. Pulihkan modul VPS bot lama dari `dist` | DO dan multi-token pernah jalan | Cuma hasil build, terikat sistem tenant lama, tanpa Linode dan masa aktif |

Dipakai: A, dengan klien DO lama sebagai acuan penanganan error.

## Yang dilihat buyer

```
🖥️ Beli VPS/RDP
 → DigitalOcean | Linode
 → 2 vCPU · 4 GB · 80 GB   (mulai Rp…)
 → Durasi: 1 hari Rp… | 7 hari Rp… | 30 hari Rp…
 → Region
 → Linux: Ubuntu/Debian | Windows: daftar image installer
 → Ringkasan → Bayar Saldo | Bayar QRIS
```

- Progress dikirim seperti installer sekarang. Hasil akhir: IP, username, password, tanggal berakhir.
- **VPS Saya**: status, spek, OS, region, sisa waktu, sisa garansi, tombol lihat kredensial, dan tombol **Klaim Garansi** selama garansi berlaku (hanya pemilik order).
- Ringkasan menampilkan: server dan semua datanya dihapus permanen saat masa aktif habis.

## Yang dilihat admin

**API key.** Tambah (label + key), cek, aktif/nonaktif, prioritas, hapus. Pesan berisi key langsung dihapus dari chat. Key yang masih punya server aktif tidak bisa dihapus.

**Produk.** Pilih provider, lalu spek dari daftar live beserta modal USD/bulan. Isi harga dan lama garansi per durasi (0 = tanpa garansi, maksimal sama dengan durasi), maksimal klaim (jumlah penggantian per order, awal: 1), biaya tambahan Windows, region, dan status on/off. Spek tanpa harga tidak tampil ke buyer.

**Limit & traffic.**

```
🟢 DO utama       server 7/25 · sisa 18 · pool traffic 412/2000 GB
🟢 Linode A       server 3/10 (limit manual) · pool traffic 120/9141 GB
```

| Data | DigitalOcean | Linode |
|---|---|---|
| Server terpakai | Daftar droplet | Daftar instance |
| Limit server | Dari API akun | Tidak ada operasi baca kuota di spesifikasi API resmi; admin isi manual |
| Pool traffic akun | `/v2/billing/my/bandwidth_usage` | `/v4/account/transfer` |
| Traffic per VPS | **Estimasi**: API hanya memberi kecepatan (Mbps), dijumlahkan terhadap waktu | Angka pasti, `/linode/instances/{id}/transfer` (bulan berjalan) |

- Angka estimasi ditandai `≈`. Data yang gagal diambil tampil "tidak tersedia", bukan 0.
- Daftar VPS bisa diurutkan dari traffic terbesar. Admin diberi tahu saat slot tersisa ≤ 2 atau pool traffic ≥ 80%.
- Key DO dengan izin terbatas bisa kekurangan akses billing/monitoring; hasil "Cek key" menyebut izin yang kurang.

**Pesanan.** Daftar dan detail, coba lagi, refund ke saldo, hapus server. Refund dan hapus meminta konfirmasi. Semua aksi masuk audit log tanpa key atau password.

**Klaim garansi.** Daftar klaim berisi hasil cek bot dan keputusannya. Admin bisa menyetujui atau menolak klaim yang tidak bisa diputuskan bot.

## Garansi

**Pengecekan saat buyer klaim**

1. Bot mencoba port SSH (Linux) atau RDP (Windows) 3 kali dalam sekitar 2 menit. Bot juga mengecek koneksinya sendiri supaya gangguan di sisi bot tidak dianggap VPS rusak.
2. Bot mengambil status server dari DO/Linode, apa pun hasil langkah 1.
3. Hasilnya diputuskan:

| Akses dari bot | Status di DO/Linode | Tindakan |
|---|---|---|
| Bisa | Aktif | Klaim ditolak. Buyer diberi hasil cek, saran cek jaringan/password, dan tombol hubungi admin |
| Tidak bisa | Mati | Dinyalakan, lalu dicek ulang. Kalau pulih, selesai tanpa penggantian |
| Tidak bisa | Aktif | Direstart satu kali, lalu dicek ulang. Kalau pulih, selesai |
| Tidak bisa | Tetap gagal setelah langkah di atas | Buyer ditawari VPS baru |
| Tidak bisa | Server hilang atau akun terkunci | Buyer langsung ditawari VPS baru |
| Apa pun | Status tidak bisa dibaca, atau koneksi bot bermasalah | Belum diputuskan; dicoba lagi, lalu diteruskan ke admin |

**Penggantian**

- Spek dan jenis OS (Linux/Windows) sama dengan order awal. Buyer boleh memilih region dan versi OS lain yang tersedia.
- Pengganti memakai tanggal berakhir order awal. Garansi juga tidak diulang: garansi 7 hari yang dipakai di hari ke-3 tersisa 4 hari, selama batas penggantian belum habis.
- Klaim yang diajukan sebelum garansi habis tetap sah walau prosesnya selesai sesudahnya.
- Sebelum konfirmasi, buyer diberi tahu bahwa data di VPS lama tidak dipindahkan dan akan hilang.
- VPS baru dibuat dulu. VPS lama dihapus setelah yang baru siap. Akun yang terkunci dilewati.
- Jika slot habis atau pembuatan gagal, klaim tetap terbuka dan admin diberi tahu. Refund garansi diputuskan admin.
- Pulih setelah dinyalakan atau direstart tidak mengurangi jatah penggantian.
- Satu order hanya boleh punya satu klaim berjalan, dengan jeda 10 menit antar klaim.

Batasan: bot tidak bisa membedakan server rusak dengan buyer yang mengganti port atau salah mengatur firewall. Karena itu jumlah penggantian dibatasi.

## Aturan

1. Harga, spek, durasi, garansi, region, dan OS dikunci saat order dibuat.
2. Ketersediaan slot dicek sebelum bayar dan sekali lagi sebelum membuat server. Slot dipesan secara atomik supaya dua order tidak berebut slot terakhir.
3. Akun dipilih menurut prioritas di antara key yang aktif, sehat, dan punya slot.
4. Masa aktif dihitung sejak server **siap dipakai**, bukan sejak bayar.
5. Tiap server, termasuk pengganti, punya nama unik (nomor order + urutan) yang disimpan sebelum permintaan create. Jika hasil create tidak jelas (timeout/5xx), bot mencari server dengan nama itu dulu dan tidak langsung create ulang.
6. Jika penyediaan pertama gagal pasti (bukan penggantian garansi): server dihapus, lalu harga dikembalikan ke saldo tepat sekali. Jika statusnya tetap tidak jelas, order masuk "Perlu dicek" dan admin diberi tahu.
7. Windows hanya ditawarkan jika spek memenuhi syarat image (storage, RAM, CPU, x64).
8. Pengingat: H-3 dan H-1 bila durasinya cukup panjang, serta 3 jam sebelum habis.
9. Saat habis, semua server milik order, termasuk yang lama atau sedang dibuat untuk garansi, langsung dihapus. Masa tenggang tidak dipakai karena tidak ada perpanjangan dan server yang cuma dimatikan tetap ditagih. Gagal hapus dicoba terus dan admin diberi tahu.
10. Bot hanya boleh menghapus server yang ID, akun, dan namanya cocok dengan order. Server lain di akun owner tidak disentuh.

## Teknis

**Data baru**
- `CloudCredential`: provider, label, key terenkripsi (`src/vps/crypto.ts`, `select: false`), identitas akun, prioritas, status, limit manual, hasil cek terakhir.
- `CloudPlan`: provider, slug spek, CPU/RAM/disk, modal, `prices[{days, price, warrantyDays}]`, `maxReplacements`, tambahan Windows, region, aktif.
- `CloudOrder`: snapshot pilihan, status, server aktif, `readyAt`, `warrantyUntil`, `expiresAt`, jumlah penggantian, pengingat terkirim.
- `CloudServer`: order, urutan, akun, ID dan nama server, IP, password terenkripsi, status, data traffic. Satu order bisa punya beberapa server karena garansi.
- `CloudWarrantyClaim`: order, server lama dan baru, hasil cek akses dan provider, tindakan, status, keputusan admin.

**Status order**

```
PENDING_PAYMENT → PAID → CREATING → BOOTING → [INSTALLING_WINDOWS] → ACTIVE → DELETING → EXPIRED
                   └→ REVIEW | REFUNDED | CANCELLED

Klaim: CHECKING → RECOVERING → OFFERED → REPLACING → REPLACED
           └→ REJECTED | RECOVERED | NEEDS_ADMIN
```

Order tetap `ACTIVE` selama klaim berjalan, jadi penghitung masa aktif tidak berhenti.

**Komponen**
- `src/cloud/providers/`: satu antarmuka untuk DO dan Linode (akun, spek, region, create, cari menurut nama, detail/status, nyalakan, restart, hapus, traffic). Pesan error tidak boleh memuat key.
- `src/plugins/cloud/` untuk buyer, `src/plugins/cloudadmin/` untuk admin.
- `src/workers/processors/cloud.ts`: queue `cloud-provision`, serta tugas berkala untuk masa aktif, pengingat, pemulihan order, dan traffic.

**Penyesuaian kode lama**
- Pembayaran: jenis `CLOUD` pada payment, cabang settlement dan invoice kedaluwarsa di worker pembayaran, serta jenis ledger charge/refund baru. Saldo dipotong dan order dibuat dalam satu transaksi.
- Windows: worker cloud memanggil `installVps` langsung lewat catatan install internal, bukan queue `vps-install`, supaya pesan, tombol refund, dan testimoni installer lama tidak ikut terkirim.
- `installVps` sekarang membuat password RDP sendiri dan baru mengembalikannya di akhir. Perlu opsi menerima password yang sudah disimpan, supaya kredensial tidak hilang kalau bot restart di tengah install.
- Setelah restart, tahap yang belum menulis disk boleh diulang. Tahap sesudah reboot hanya menunggu RDP; installer tidak dijalankan ulang.

**Server Linux**: login root dengan password acak, lewat user-data di DO dan `root_pass` di Linode.

## Urutan rilis

1. **DO, Linux + Windows**: key, produk, pembelian, masa aktif, refund, garansi, limit, traffic.
2. **Linode Linux**, memakai alur yang sama.
3. **Linode Windows**: jalurnya sudah dibuat (ID disk, boot direct disk lewat API), tetapi mulai OFF per produk sampai satu instalasi nyata berhasil sampai login RDP.

## Pengujian

- Unit: perubahan status, pemilihan akun dan slot, refund sekali, masa aktif dan pengingat, perhitungan traffic, syarat Windows, sensor key di error.
- Garansi: setiap baris tabel keputusan, beli 30 hari + ganti di hari ke-3 = sisa 27 hari, klaim di batas akhir garansi, klaim dobel, batas penggantian, slot habis, dan masa aktif habis saat penggantian berjalan.
- Klien provider memakai HTTP palsu: sukses, 401/403, 429, limit penuh, dan timeout saat create.
- Regresi: seluruh tes yang ada, typecheck, lint, dan build.
- Uji nyata butuh key dan izin owner karena menimbulkan biaya: satu Linux dan satu Windows di DO, termasuk hapus otomatis. Sekalian dicek apakah metrik traffic DO tetap masuk setelah Windows terpasang.

## Diserahkan ke pembuat

Teks tombol, ukuran halaman daftar, jeda polling, dan jumlah proses paralel (awal: 2).
