# Catur Server (Termux)

Server akun, simpan progres, papan peringkat, chat room, dan sinyal voice untuk Catur Rank.
File game ada di `public/index.html`, jadi update game cukup ganti file itu.

## Pasang di Termux
```
pkg update && pkg install nodejs -y
termux-wake-lock
cd catur-server
npm install
node server.js
```
Cek: buka `http://localhost:3000` di browser HP.

## Biar jalan terus
```
nohup node server.js > server.log 2>&1 &
```
Matikan penghemat baterai untuk Termux di pengaturan HP.

## Akses dari internet (wajib HTTPS untuk mic)
```
pkg install cloudflared -y
cloudflared tunnel --url http://localhost:3000
```
Alamat `https://....trycloudflare.com` yang muncul adalah alamat game. Alamat ini berubah tiap dijalankan.
Untuk alamat tetap, pakai tunnel bernama dengan domain milikmu (misal game.myditz.web.id).

## Update game
1. Ganti `public/index.html` dengan versi baru.
2. Untuk memberi tahu aplikasi ada versi baru, jalankan ulang dengan `GAME_VERSION=1.1.1 node server.js`.
Pemain tidak perlu memasang ulang apa pun.

## Loading screen
Intro bidak (pion, kuda, panah, uskup, benteng, ratu) tampil saat game dibuka, lalu progress bar menunggu server (`/api/health`). Ketuk layar setelah 1 detik untuk melewati. Otomatis singkat kalau HP mengaktifkan "kurangi animasi".

## Voice chat (mic)
Mic aktif di **Room online** (lawan manusia): masuk Room, ketuk 🎙️, lawan ketuk 🎙️ juga, lalu suara tersambung langsung antar HP (WebRTC). Ketuk lagi untuk mute, 📴 untuk akhiri. Lawan bot hanya chat simulasi.

Syarat:
- Harus login akun dan buka lewat **HTTPS** (tunnel cloudflared sudah HTTPS).
- Jaringan seluler yang ketat kadang butuh server TURN. Isi lewat env (opsional):
  `TURN_URL=turn:alamat:3478 TURN_USER=nama TURN_PASS=sandi node server.js`
  (beberapa URL dipisah koma). Tanpa ini dipakai STUN Google, cukup untuk WiFi dan banyak jaringan seluler.

### Kalau game dibungkus APK (WebView)
Mic di WebView butuh izin dari sisi APK. Di `AndroidManifest.xml`:
```xml
<uses-permission android:name="android.permission.RECORD_AUDIO"/>
<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS"/>
```
Di Activity yang memegang WebView:
```java
webView.getSettings().setJavaScriptEnabled(true);
webView.getSettings().setDomStorageEnabled(true);
webView.getSettings().setMediaPlaybackRequiresUserGesture(false);
webView.setWebChromeClient(new WebChromeClient() {
  @Override public void onPermissionRequest(final PermissionRequest request) {
    runOnUiThread(() -> {
      if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
        request.grant(request.getResources());
      } else {
        requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 1);
        request.deny(); // pemain ketuk mic sekali lagi setelah mengizinkan
      }
    });
  }
});
```
APK yang hanya membuka alamat game lewat Chrome Custom Tab/TWA cukup meminta izin mic dari Chrome.

## Event dan APK admin
Event (Natal, Ramadan, dll) dibuat lewat `admin.html`, bisa dibuka di Chrome atau lewat APK Catur Admin.
Jalankan server dengan kunci admin (minimal 8 karakter, jangan dibagikan):
```
ADMIN_KEY=kunciRahasiaKamu node server.js
```
Tanpa `ADMIN_KEY`, fitur admin nonaktif. Salah kunci 10x dari satu IP akan diblokir 10 menit.

Hadiah per event: koin, proteksi rank, dan border avatar (warna 1, warna 2, emoji hiasan). Pemain melihat kartu event di
lobi saat event aktif dan klaim sekali per akun (dicatat server, jadi tidak bisa klaim ulang dari HP lain). Border yang
sudah diklaim tetap dimiliki setelah event berakhir dan bisa dipakai di Toko > Border avatar.

Endpoint tambahan:
- `GET /api/events` (event aktif), `POST /api/events/claim` (login, isi: `id`)
- Admin (header `X-Admin-Key`): `GET /api/admin/events`, `POST /api/admin/events` (buat/ubah), `POST /api/admin/events/delete`

## Inbox: hadiah ke satu pemain dan pengumuman global
Dikirim dari tab **Kirim** di `admin.html` (atau APK Catur Admin). Pemain melihatnya di ikon 📬 di lobi.
- Tujuan: satu pemain (isi username) atau semua pemain (pengumuman global).
- Isi: judul, pesan, dan hadiah opsional (koin, proteksi rank, border avatar). Tanpa hadiah, pesan jadi pengumuman biasa.
- Hadiah diklaim pemain sendiri, sekali per akun (dicatat server). Pengumuman global hanya terlihat oleh akun yang sudah ada saat dikirim.
- Pesan otomatis terhapus setelah 90 hari. Admin bisa melihat jumlah dibaca/diklaim dan menghapus pesan.

Endpoint pemain (login): `GET /api/inbox`, `POST /api/inbox/read` (`id`), `POST /api/inbox/claim` (`id`).
Endpoint admin (header `X-Admin-Key`): `GET /api/admin/inbox`, `POST /api/admin/inbox/send` (`to` = username atau `*`, `title`, `msg`, `coins`, `prot`, `items`), `POST /api/admin/inbox/delete`.

## CS 24 jam
Tombol 🎧 **CS 24 Jam** melayang di lobi. Pemain mengirim pesan, admin membalas dari tab **CS** di `admin.html` / APK admin.
Balasan muncul di tab CS pemain (cek otomatis tiap 8 detik saat dibuka, badge di lobi tiap 30 detik).
"24 jam" artinya pesan bisa dikirim kapan saja dan masuk antrean; balasan tetap dikirim manual oleh admin.
Pesan pertama pemain dijawab otomatis dengan tanda terima. Batas: 500 karakter per pesan, 15 pesan berturut-turut tanpa balasan.

Endpoint pemain: `GET /api/cs`, `POST /api/cs/send` (`text`).
Endpoint admin: `GET /api/admin/cs`, `POST /api/admin/cs/thread` (`u`), `POST /api/admin/cs/reply` (`u`, `text`), `POST /api/admin/cs/delete` (`u`).

## Endpoint
- `POST /api/register`, `POST /api/login` (isi: `u`, `p`)
- `GET/PUT /api/progress` (header `Authorization: Bearer <token>`)
- `GET /api/leaderboard`, `GET /api/version`, `GET /api/health`
- `GET /api/ice` (butuh login): daftar STUN/TURN untuk voice
- WebSocket `/ws?token=<token>`: `join`, `leave`, `chat`, `relay`

Data tersimpan di `data/db.json`. Cadangkan file itu secara berkala.
