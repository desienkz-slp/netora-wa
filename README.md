# NETORA WA Gateway (Self-Hosted)

Aplikasi **Multi-Device WhatsApp Gateway** berbasis [Baileys](https://github.com/WhiskeySockets/Baileys) + Node.js Express, dirancang untuk integrasi billing/CRM/automation, termasuk dukungan **Hermes Webhook** untuk CS Digital berbasis AI.

---

## 🚀 Fitur Lengkap

### Core Gateway
- **Multi-Device / Multi-Tenant**: Banyak nomor WA aktif dalam 1 server.
- **Auto Resume Session**: Sesi tetap dipulihkan saat server restart.
- **Send Personal & Group**: Kirim pesan ke nomor personal atau group `@g.us`.
- **Session Control**: Start, QR scan, reconnect, logout, delete session.
- **Auto-Cleanup Zombie Sessions**: Otomatis menghapus sesi yang belum scan QR atau terputus > 24 jam.

### Dashboard
- **Dashboard UI**: Monitoring status semua device real-time.
- **Create Device + QR Modal**: Provisioning nomor baru cepat.
- **Tester kirim pesan**: Uji kirim dari UI (nomor / group).
- **Search + Pagination**: Manajemen device skala besar lebih mudah.
- **Footer Versioning**: Menampilkan **versi aplikasi + commit git + branch**.

### Hermes AI CS
- **Incoming Message Forwarding** ke endpoint Hermes.
- **Auto Reply** dari response webhook (`reply`/`message`).
- **Retry + Timeout** untuk ketahanan jaringan.
- **Webhook Logs** untuk audit/troubleshooting.
- **Command Mode** (opsional): Hermes bisa kirim command `send` / `broadcast`.
- **Hardening Command**:
  - rate-limit command per menit,
  - opsi disable broadcast command.

### Security & Hardening
- **Basic Auth** untuk semua endpoint API sensitif.
- **Webhook Signature (HMAC SHA256)** opsional.
- **Allowlist IP** untuk endpoint test webhook.
- **Config Driven** (`config.json`) agar semua setting tersentral.

### Update System (GitHub as Source of Truth)
- **GitHub sebagai control version tunggal**.
- **In-App Update**: cek update & trigger update dari dashboard.
- **Server Auto Update Service** (systemd timer) untuk sync berkala dari GitHub.

---

## 🧱 Arsitektur Version Control

- Repository utama: `https://github.com/desienkz-slp/netora-wa.git`
- Branch produksi default: `main`
- Server **wajib pull dari GitHub** (tidak direct edit di server produksi).
- Update app:
  1. perubahan di lokal,
  2. commit + push ke GitHub,
  3. server tarik update via pull (manual/in-app/auto-update service).

---

## 🔧 Fresh Install (Production Ready)

> Rekomendasi OS: Ubuntu 22.04 / 24.04

### 1) Clone repo
```bash
git clone https://github.com/desienkz-slp/netora-wa.git
cd netora-wa
```

### 2) Jalankan installer
```bash
sudo bash install.sh
```

Script install akan otomatis:
1. install dependency sistem (curl/git/ca-certificates),
2. install Node.js 20 LTS,
3. install PM2,
4. set Git remote + checkout branch `main` dari GitHub,
5. install npm dependencies,
6. normalisasi `config.json` agar support fitur baru,
7. start PM2 (`netora-wa`) + save startup,
8. pasang **auto-update system service**:
   - `/usr/local/bin/netora-wa-autoupdate.sh`
   - `netora-wa-autoupdate.service`
   - `netora-wa-autoupdate.timer` (tiap 5 menit)

### 3) Buka dashboard
```text
http://IP_SERVER:3000
```
Default login:
- Username: `superadmin`
- Password: `admin123`

> **Wajib ganti login default setelah pertama kali install.**

---

## ⚙️ Konfigurasi Penting (`config.json`)

Contoh struktur terbaru:

```json
{
  "username": "superadmin",
  "password": "admin123",
  "autoDeleteUnconnectedHours": 24,
  "hermesWebhook": {
    "enabled": false,
    "url": "",
    "authToken": "",
    "signatureSecret": "",
    "allowedIps": [],
    "timeoutMs": 10000,
    "retryCount": 2,
    "retryDelayMs": 1200,
    "rateLimitPerMinute": 20,
    "sendIncoming": true,
    "sendFromMe": false,
    "autoReply": true,
    "allowCommands": true,
    "commandAllowBroadcast": false
  },
  "autoUpdate": {
    "enabled": true,
    "branch": "main"
  }
}
```

---

## 📡 API Endpoint Ringkas

| Method | Endpoint | Keterangan |
|---|---|---|
| POST | `/api/session/start` | Start session baru |
| GET | `/api/qr?sessionId=...` | Ambil QR string |
| GET | `/api/status?sessionId=...` | Cek status session |
| POST | `/api/send` | Kirim pesan |
| GET | `/api/groups?sessionId=...` | Ambil daftar group |
| GET | `/api/sessions` | List semua session |
| POST | `/api/session/reconnect` | Reconnect session |
| POST | `/api/session/repair` | Repair / bersihkan cache ratchet desync tanpa logout |
| POST | `/api/sessions/cleanup` | Trigger manual pembersihan sesi kedaluwarsa (> 24 jam belum terhubung) |
| POST | `/api/session/logout` | Logout WA session |
| POST | `/api/session/delete` | Hapus session |
| POST | `/api/settings/auth` | Ganti login dashboard |
| GET | `/api/settings/hermes-webhook` | Get konfigurasi webhook |
| POST | `/api/settings/hermes-webhook` | Save konfigurasi webhook |
| POST | `/api/settings/hermes-webhook/test` | Uji koneksi webhook |
| GET | `/api/settings/hermes-webhook/logs?limit=25` | Ambil log webhook |
| GET | `/api/system/check-update` | Cek update dari GitHub |
| POST | `/api/system/trigger-update` | Trigger update + restart |
| GET | `/api/system/version` | Ambil versi + commit + branch |

---

## 🤖 Format Payload Hermes Webhook

### Payload dari NETORA ke Hermes
```json
{
  "event": "incoming_message",
  "source": "netora-wa",
  "sessionId": "cabang_a",
  "fromMe": false,
  "remoteJid": "62812xxxx@s.whatsapp.net",
  "senderJid": "62812xxxx@s.whatsapp.net",
  "pushName": "Budi",
  "text": "Halo, saya mau tanya paket internet",
  "messageId": "BAE5...",
  "timestamp": 1727671001
}
```

### Balasan auto-reply dari Hermes
```json
{ "reply": "Halo Kak, siap dibantu. Mau paket area mana?" }
```

### Command mode (opsional)
```json
{
  "reply": "Baik kak, kami proses",
  "command": {
    "action": "send",
    "to": "08123456789",
    "message": "Halo, ini follow up dari CS"
  }
}
```

---

## 🔄 Panduan Cara Update Sistem

Terdapat 3 cara untuk memperbarui NETORA WA Gateway ke versi terbaru dari GitHub:

### Cara 1: 1-Click Update dari Dashboard (Paling Mudah)
1. Buka Dashboard Web NETORA WA Gateway (`http://IP_SERVER:3000`).
2. Login menggunakan akun admin Anda.
3. Di navbar / header dashboard, periksa indikator versi. Jika ada commit terbaru di GitHub, tombol **Update** akan aktif / menyala.
4. Klik tombol **Update**. Sistem akan menjalankan `git pull origin main`, menginstal dependency baru, dan me-restart service PM2 secara otomatis tanpa downtime yang lama.

---

### Cara 2: Update Manual via SSH (Terminal Server)
Jika ingin melakukan update langsung melalui terminal server (misalnya saat server 172.18.20.141):
```bash
# 1. Masuk ke server via SSH
ssh root@172.18.20.141

# 2. Masuk ke folder aplikasi
cd /var/www/netora-wa

# 3. Tarik perubahan terbaru dari GitHub
git pull origin main

# 4. Update dependensi (jika ada pembaruan package)
npm install --omit=dev

# 5. Restart service PM2
pm2 restart netora-wa

# 6. Verifikasi status dan log service
pm2 status
pm2 logs netora-wa --lines 30 --nostream
```

---

### Cara 3: Melalui HTTP API (Automation / Script)
Anda dapat memicu pembaruan sistem secara remote menggunakan cURL:
```bash
curl -X POST http://IP_SERVER:3000/api/system/trigger-update \
  -u superadmin:admin123
```

---

## 🛠️ Panduan Perbaikan Chat "Menunggu Pesan Ini..." (E2EE Desync)

Jika terdapat pesan yang tertahan dengan keterangan *"Menunggu pesan ini. Ini mungkin membutuhkan waktu beberapa saat"* di WhatsApp penerima:

1. **Via Dashboard**: Klik tombol **"Repair Kunci"** (warna ungu) pada baris device terkait.
2. **Via cURL API**:
   ```bash
   curl -X POST http://IP_SERVER:3000/api/session/repair \
     -H "Content-Type: application/json" \
     -u superadmin:admin123 \
     -d '{"sessionId": "nama-device"}'
   ```
*Fitur ini akan membersihkan cache ratchet kunci yang desinkronisasi dan membangun ulang sesi secara otomatis **tanpa perlu scan QR ulang**.*

---

## 🔁 Auto Update System (Server Timer)

Cek timer:
```bash
systemctl status netora-wa-autoupdate.timer
systemctl list-timers | grep netora-wa
```

Jalankan manual auto-updater:
```bash
sudo /usr/local/bin/netora-wa-autoupdate.sh
```

Lihat log:
```bash
journalctl -u netora-wa-autoupdate.service -n 100 --no-pager
```

---

## 🛡️ Hardening Checklist Production

- [ ] Ganti username/password default dashboard.
- [ ] Isi `hermesWebhook.authToken`.
- [ ] Aktifkan `signatureSecret` (HMAC) jika Hermes support.
- [ ] Isi `allowedIps` jika endpoint test dibatasi IP tertentu.
- [ ] Set `commandAllowBroadcast=false` jika tidak dibutuhkan.
- [ ] Aktifkan HTTPS + reverse proxy (Nginx/Traefik).
- [ ] Backup rutin file `config.json` + folder `sessions/`.

---

**Developer:** upluk-upluk_dev
