# LabCheckIn API

![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)
![Express](https://img.shields.io/badge/Express-5.2-000000?logo=express&logoColor=white)
![Firebase](https://img.shields.io/badge/Firebase-Admin-DD2C00?logo=firebase&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-Supported-2496ED?logo=docker&logoColor=white)

LabCheckIn API merupakan REST API yang menyediakan layanan backend untuk **LabCheckIn**, sebuah aplikasi pengelolaan kegiatan praktikum laboratorium.

API ini dikembangkan menggunakan Express dan TypeScript dengan mengintegrasikan Firebase Authentication, Cloud Firestore, Midtrans Sandbox, dan Expo Push Notifications untuk mendukung pengelolaan presensi, penjadwalan praktikum, perizinan, serta pembayaran denda.

LabCheckIn API bertanggung jawab atas operasi yang memerlukan validasi dan otorisasi pada sisi server, konsistensi transaksi basis data, serta integrasi dengan layanan eksternal.

## Fitur Utama

### Autentikasi dan Otorisasi

- Verifikasi Firebase ID Token.
- Pemeriksaan pencabutan token dan status akun pengguna.
- Otorisasi berdasarkan peran pengguna.
- Validasi kepemilikan dan hak akses terhadap sumber daya.

### Pengelolaan Presensi

- Penerbitan kode QR dengan masa berlaku terbatas.
- Pemulihan kode QR yang masih aktif tanpa menerbitkan kode baru.
- Validasi kode QR dan keanggotaan praktikan.
- Verifikasi lokasi berdasarkan geofence laboratorium.
- Validasi waktu pengambilan dan akurasi lokasi.
- Pencatatan presensi menggunakan transaksi Firestore.
- Perhitungan denda keterlambatan berdasarkan kebijakan sesi praktikum.

### Pengelolaan Sesi dan Penjadwalan

- Pemeriksaan ketersediaan ruangan laboratorium.
- Pembuatan dan pembukaan sesi praktikum.
- Pencegahan konflik penggunaan ruangan.
- Pengajuan perubahan jadwal praktikum.
- Persetujuan dan penolakan perubahan jadwal oleh Aslab.
- Pengambilan informasi historis kelas.
- Pengiriman notifikasi terkait sesi praktikum.

### Pengelolaan Kelas dan Laboratorium

- Pembuatan dan perubahan data kelas.
- Pembuatan dan perubahan data laboratorium.
- Validasi keunikan identitas katalog.
- Validasi referensi Asprak dan laboratorium.
- Pencegahan penghapusan laboratorium yang masih memiliki referensi terkait.

### Pengelolaan Denda dan Pembayaran

- Integrasi pembayaran melalui Midtrans Snap Sandbox.
- Pembuatan transaksi pembayaran denda.
- Verifikasi status pembayaran.
- Validasi tanda tangan webhook Midtrans.
- Pengambilan status pembayaran yang tersimpan.
- Riwayat pembayaran dengan pagination.
- Rekapitulasi pembayaran untuk Aslab.
- Rekonsiliasi transaksi pembayaran melalui background worker.
- Pencatatan pembayaran ganda untuk peninjauan lebih lanjut.

### Pengelolaan Perizinan

- Persetujuan dan penolakan pengajuan izin oleh Asprak.
- Validasi kewenangan peninjau.
- Validasi catatan peninjauan.
- Pencatatan keputusan dan pembuatan pekerjaan notifikasi secara atomik.

### Push Notifications

- Registrasi dan penghapusan Expo Push Token.
- Pengelolaan token berdasarkan instalasi aplikasi.
- Pelepasan registrasi perangkat menggunakan detachment secret.
- Penyimpanan pekerjaan notifikasi pada Firestore.
- Pengiriman notifikasi melalui background worker.
- Pemeriksaan Expo Push Ticket dan Push Receipt.
- Mekanisme percobaan ulang pengiriman.
- Pembersihan registrasi perangkat yang tidak valid.

## Teknologi yang Digunakan

| Teknologi | Kegunaan |
| --- | --- |
| Node.js | Runtime aplikasi backend |
| TypeScript | Pengembangan aplikasi dengan static typing |
| Express 5 | HTTP server dan REST API |
| Firebase Admin SDK | Verifikasi autentikasi dan akses Firestore |
| Cloud Firestore | Penyimpanan data dan transaksi basis data |
| Midtrans Snap Sandbox | Pemrosesan dan verifikasi pembayaran |
| Expo Server SDK | Pengiriman push notification |
| Undici | Komunikasi HTTP dengan layanan eksternal |
| Express Rate Limit | Pembatasan jumlah permintaan HTTP |
| Docker | Kontainerisasi aplikasi |
| Nginx | Reverse proxy dan terminasi HTTPS |

## Arsitektur Sistem

LabCheckIn API berperan sebagai perantara antara aplikasi LabCheckIn dan layanan backend yang memerlukan akses serta validasi pada sisi server.

Firebase Authentication digunakan untuk memperoleh identitas pengguna, sedangkan API melakukan verifikasi identitas, otorisasi, dan validasi aturan bisnis sebelum menjalankan operasi terhadap Firestore maupun layanan eksternal.

```mermaid
flowchart TD
    Client["Aplikasi LabCheckIn"]
    Auth["Firebase Authentication"]
    Proxy["Nginx / HTTPS"]
    API["LabCheckIn REST API"]
    Middleware["Middleware dan Autentikasi"]
    Routes["Routes dan Controllers"]
    Services["Business Logic Services"]
    Firestore["Cloud Firestore"]
    Midtrans["Midtrans Sandbox"]
    Expo["Expo Push Service"]
    Worker["Background Workers"]

    Client -->|Autentikasi| Auth
    Auth -->|Firebase ID Token| Client
    Client -->|HTTPS Request| Proxy
    Proxy --> API
    API --> Middleware
    Middleware -->|Verifikasi Token| Auth
    Middleware --> Routes
    Routes --> Services
    Services --> Firestore
    Services --> Midtrans
    Midtrans -->|Webhook| Proxy
    API --> Worker
    Worker --> Firestore
    Worker --> Expo
    Worker --> Midtrans
    Expo -->|Push Notification| Client
```

### Peran Pengguna

| Peran | Identifier | Tanggung Jawab |
| --- | --- | --- |
| Koordinator Laboratorium (Aslab) | `coordinator` | Pengelolaan kelas dan laboratorium, peninjauan perubahan jadwal, serta rekapitulasi pembayaran |
| Asisten Praktikum (Asprak) | `assistant` | Pengelolaan sesi pada kelas yang ditugaskan, penerbitan QR, dan peninjauan perizinan |
| Praktikan | `student` | Validasi QR, presensi, dan pembayaran denda |

Autentikasi digunakan untuk memastikan identitas pengguna. Otorisasi dilakukan secara terpisah berdasarkan profil pengguna, penugasan kelas, keanggotaan, dan kondisi sumber daya yang diakses.

## Struktur Proyek

```text
labcheckin-api/
├── docs/
│   ├── api.md
│   ├── deployment.md
│   └── push-notifications.md
├── public/
│   └── payment-return.html
├── src/
│   ├── config/
│   │   ├── env.ts
│   │   └── firebase.ts
│   ├── controllers/
│   │   ├── attendance.controller.ts
│   │   ├── payment.controller.ts
│   │   └── session.controller.ts
│   ├── middleware/
│   │   ├── apiCors.ts
│   │   ├── authenticate.ts
│   │   ├── errorHandler.ts
│   │   ├── rateLimiter.ts
│   │   └── requestLogger.ts
│   ├── routes/
│   │   ├── api.routes.ts
│   │   └── notification.routes.ts
│   ├── services/
│   │   ├── attendance.service.ts
│   │   ├── attendanceReadiness.ts
│   │   ├── catalog.service.ts
│   │   ├── catalogIdentifiers.ts
│   │   ├── deviceTokens.service.ts
│   │   ├── expoPush.service.ts
│   │   ├── firestoreAccess.service.ts
│   │   ├── leaveDecision.service.ts
│   │   ├── midtrans.service.ts
│   │   ├── notificationJobs.ts
│   │   ├── notificationWorker.ts
│   │   ├── payment.service.ts
│   │   ├── paymentHistory.service.ts
│   │   ├── qr.service.ts
│   │   ├── session.service.ts
│   │   └── sessionNotificationFanout.ts
│   ├── utils/
│   │   ├── crypto.ts
│   │   ├── documentId.ts
│   │   ├── geo.ts
│   │   └── sessionTime.ts
│   ├── app.ts
│   └── index.ts
├── test/
│   ├── apiCors.test.mjs
│   └── deviceTokenDetachment.test.mjs
├── .dockerignore
├── .env.example
├── .gitignore
├── compose.yaml
├── Dockerfile
├── koordinat_fsm_undip.json
├── package-lock.json
├── package.json
├── tsconfig.json
└── README.md
```

### Pembagian Tanggung Jawab Modul

| Modul | Tanggung Jawab |
| --- | --- |
| `config/` | Konfigurasi environment dan inisialisasi Firebase |
| `controllers/` | Validasi permintaan dan penyusunan respons HTTP |
| `middleware/` | Autentikasi, CORS, rate limiting, logging, dan penanganan galat |
| `routes/` | Definisi endpoint dan pemetaan request handler |
| `services/` | Implementasi aturan bisnis, transaksi, dan integrasi layanan eksternal |
| `utils/` | Fungsi utilitas yang digunakan oleh beberapa modul |
| `public/` | Halaman statis untuk pengembalian pengguna dari pembayaran |
| `test/` | Pengujian regresi |
| `docs/` | Dokumentasi teknis dan integrasi |

## Instalasi dan Konfigurasi

### Prasyarat

- Node.js 24.12 atau lebih baru dalam seri Node.js 24, atau Node.js 26.
- npm.
- Akses terhadap proyek Firebase LabCheckIn.
- Firebase Application Default Credentials dengan hak akses yang sesuai.
- Kredensial Midtrans Sandbox untuk fitur pembayaran.
- Docker dan Docker Compose apabila menggunakan deployment berbasis kontainer.

### 1. Clone Repository

```bash
git clone https://github.com/kafeyangasli/labcheckin-api.git
cd labcheckin-api
```

### 2. Instalasi Dependensi

```bash
npm ci
```

Repository telah menyediakan `package-lock.json` untuk menjaga konsistensi versi dependensi.

### 3. Konfigurasi Environment Variables

Salin berkas `.env.example` menjadi `.env`.

Linux atau macOS:

```bash
cp .env.example .env
```

Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

Sesuaikan konfigurasi Firebase dan layanan eksternal yang diperlukan.

### 4. Konfigurasi Kredensial Firebase

Firebase Admin SDK menggunakan Application Default Credentials (ADC).

Apabila menggunakan berkas service account, simpan berkas tersebut di luar repository dan tentukan lokasi absolutnya melalui environment variable berikut:

```env
GOOGLE_APPLICATION_CREDENTIALS=/absolute/path/to/serviceAccountKey.json
```

Identitas service account harus memiliki hak akses baca dan tulis Firestore serta hak akses Firebase Authentication yang diperlukan, termasuk `firebaseauth.users.get` untuk pemeriksaan pencabutan token dan status akun.

Jangan menyimpan service account maupun kredensial layanan eksternal ke dalam version control.

### 5. Menjalankan Development Server

```bash
npm run dev
```

Secara default, server dapat diakses melalui:

```text
http://127.0.0.1:3000
```

Perintah tersebut menjalankan entry point TypeScript menggunakan watch mode pada Node.js.

Untuk pengembangan menggunakan perangkat fisik, sesuaikan `HOST` dengan alamat IP jaringan lokal yang dapat diakses perangkat.

### 6. Pemeriksaan Ketersediaan Server

```bash
curl http://127.0.0.1:3000/health
```

Respons yang diharapkan:

```json
{
  "status": "ok"
}
```

Endpoint tersebut hanya menunjukkan bahwa proses API sedang berjalan. Endpoint ini tidak melakukan pemeriksaan konektivitas Firebase, ketersediaan Midtrans, maupun keberhasilan pengiriman notifikasi.

## Environment Variables

### Konfigurasi Server

| Variabel | Nilai Default | Keterangan |
| --- | --- | --- |
| `NODE_ENV` | `development` | Lingkungan aplikasi: `development`, `production`, atau `test` |
| `HOST` | `127.0.0.1` | Alamat IPv4 atau IPv6 server. Mode production mewajibkan alamat loopback |
| `PORT` | `3000` | Port HTTP server |
| `FIREBASE_PROJECT_ID` | Wajib diisi | Identifier proyek Firebase |
| `GOOGLE_APPLICATION_CREDENTIALS` | ADC discovery | Lokasi absolut berkas kredensial Firebase |
| `CORS_ALLOWED_ORIGINS` | Kosong | Daftar origin browser yang diizinkan, dipisahkan dengan koma |

### Konfigurasi Pembayaran dan Notifikasi

| Variabel | Nilai Default | Keterangan |
| --- | --- | --- |
| `MIDTRANS_SERVER_KEY` | Tidak ditentukan | Kredensial server Midtrans Sandbox |
| `MIDTRANS_SIGNATURE_SECRET_KEY` | Tidak ditentukan | Secret untuk verifikasi tanda tangan notifikasi Midtrans |
| `EXPO_ACCESS_TOKEN` | Tidak ditentukan | Access token apabila Expo Enhanced Push Security diaktifkan |

Implementasi Midtrans saat ini menggunakan endpoint Sandbox. Kredensial pembayaran diperlukan untuk menjalankan operasi pembayaran terkait.

### Konfigurasi Validasi Lokasi

| Variabel | Nilai Default | Keterangan |
| --- | --- | --- |
| `CHECK_IN_REQUIRE_CAPTURED_AT` | `true` | Mewajibkan timestamp pengambilan lokasi |
| `CHECK_IN_MAX_LOCATION_AGE_MS` | `60000` | Usia maksimum data lokasi dalam milidetik |
| `CHECK_IN_MAX_LOCATION_FUTURE_SKEW_MS` | `10000` | Toleransi maksimum timestamp di masa depan |
| `CHECK_IN_MAX_LOCATION_ACCURACY_METERS` | `50` | Radius ketidakpastian lokasi maksimum dalam meter |

Validasi timestamp diaktifkan secara default. Penonaktifan konfigurasi tersebut hanya diperuntukkan bagi kebutuhan migrasi klien lama yang telah dipertimbangkan secara eksplisit.

Environment variable yang tersedia pada shell memiliki prioritas terhadap nilai yang dimuat dari berkas `.env`.

## Dokumentasi Endpoint

Buka [dokumentasi API di browser](http://127.0.0.1:3000/api/v1/) saat server lokal berjalan. Di produksi, gunakan domain API dengan path `/api/v1/`.

API menyediakan dua namespace utama:

- `/api/v1` untuk autentikasi, presensi, pengelolaan katalog, penjadwalan, dan pembayaran.
- `/api` untuk pengelolaan token perangkat dan peninjauan perizinan.

### Autentikasi

Endpoint yang memerlukan autentikasi menggunakan Firebase ID Token melalui HTTP header berikut:

```http
Authorization: Bearer <firebase-id-token>
Content-Type: application/json
```

API memperoleh UID pengguna dari token yang telah diverifikasi, bukan dari identitas pengguna yang dikirimkan secara bebas melalui request body.

### Endpoint Umum

| Method | Endpoint | Autentikasi | Keterangan |
| --- | --- | --- | --- |
| GET | `/health` | Publik | Pemeriksaan proses server |
| GET | `/payment-return.html` | Publik | Halaman pengembalian pembayaran |
| GET | `/api/v1/auth/me` | Firebase | Memperoleh UID pengguna terautentikasi |

### Pengelolaan Kelas dan Laboratorium

| Method | Endpoint | Keterangan |
| --- | --- | --- |
| POST | `/api/v1/classes` | Membuat kelas |
| PATCH | `/api/v1/classes/:classId` | Mengubah data kelas |
| POST | `/api/v1/laboratories` | Membuat laboratorium |
| PATCH | `/api/v1/laboratories/:labId` | Mengubah data laboratorium |
| DELETE | `/api/v1/laboratories/:labId` | Menghapus laboratorium yang tidak memiliki referensi terkait |

Seluruh endpoint pengelolaan katalog memerlukan otorisasi Aslab.

### Presensi

| Method | Endpoint | Peran | Keterangan |
| --- | --- | --- | --- |
| POST | `/api/v1/attendance/qr/issue` | Asprak | Menerbitkan atau memperoleh QR aktif |
| POST | `/api/v1/attendance/qr/active` | Asprak | Memulihkan QR aktif |
| POST | `/api/v1/attendance/qr/validate` | Praktikan | Memvalidasi QR |
| POST | `/api/v1/attendance/check-in` | Praktikan | Melakukan presensi |

Endpoint pemulihan QR tidak menerbitkan kode QR baru. Apabila tidak terdapat QR yang dapat dipulihkan, API mengembalikan HTTP `204 No Content`.

### Sesi dan Penjadwalan

| Method | Endpoint | Keterangan |
| --- | --- | --- |
| POST | `/api/v1/sessions/availability` | Memeriksa ketersediaan laboratorium |
| POST | `/api/v1/sessions` | Membuat sesi praktikum |
| POST | `/api/v1/sessions/:sessionId/open` | Membuka sesi praktikum |
| PATCH | `/api/v1/sessions/:sessionId/schedule` | Mengajukan perubahan jadwal |
| GET | `/api/v1/sessions/:sessionId/schedule` | Memperoleh status pengajuan perubahan jadwal |
| GET | `/api/v1/sessions/schedule-requests` | Memperoleh daftar pengajuan perubahan jadwal |
| POST | `/api/v1/sessions/schedule-requests/:requestId/decision` | Meninjau pengajuan perubahan jadwal |
| GET | `/api/v1/sessions/:sessionId/historical-class` | Memperoleh informasi historis kelas |

Operasi pengelolaan sesi memperhatikan penugasan kelas, ketersediaan laboratorium, dan status sesi. Peninjauan perubahan jadwal memerlukan otorisasi Aslab.

### Pembayaran

| Method | Endpoint | Keterangan |
| --- | --- | --- |
| POST | `/api/v1/payments/create-transaction` | Membuat atau memperoleh checkout pembayaran |
| POST | `/api/v1/payments/midtrans-webhook` | Menerima notifikasi pembayaran Midtrans |
| GET | `/api/v1/payments/:orderId/status` | Memperoleh dan memverifikasi status pembayaran |
| GET | `/api/v1/payments/:orderId/snapshot` | Memperoleh status pembayaran yang tersimpan |
| GET | `/api/v1/payments/history` | Memperoleh riwayat pembayaran praktikan |
| GET | `/api/v1/payments/coordinator-report` | Memperoleh rekapitulasi pembayaran untuk Aslab |

Seluruh endpoint pembayaran memerlukan autentikasi Firebase, kecuali webhook Midtrans yang menggunakan mekanisme verifikasi notifikasi dari penyedia layanan pembayaran.

Endpoint riwayat pembayaran menerima parameter `count` dengan nilai 1 hingga 100 serta parameter opsional `after` sebagai cursor pagination.

Endpoint rekapitulasi pembayaran menerima parameter `start` dan `end` dalam format ISO 8601 UTC kanonis dengan rentang maksimum 32 hari.

### Pengelolaan Token Perangkat

| Method | Endpoint | Autentikasi |
| --- | --- | --- |
| POST | `/api/device-tokens` | Firebase |
| DELETE | `/api/device-tokens` | Firebase |
| POST | `/api/device-tokens/detach` | Installation detachment secret |

Registrasi token mengasosiasikan instalasi aplikasi dan Expo Push Token dengan pengguna terautentikasi.

Endpoint detachment memungkinkan pelepasan registrasi perangkat tanpa memerlukan sesi autentikasi Firebase yang masih aktif, dengan menggunakan secret yang sesuai.

### Peninjauan Perizinan

| Method | Endpoint | Keterangan |
| --- | --- | --- |
| POST | `/api/leave/:leaveId/approve` | Menyetujui pengajuan izin |
| POST | `/api/leave/:leaveId/reject` | Menolak pengajuan izin |

Kedua endpoint memerlukan autentikasi dan otorisasi Asprak.

Persetujuan dapat menyertakan catatan peninjauan dengan panjang maksimum 500 karakter. Penolakan mewajibkan catatan peninjauan dengan panjang 5 hingga 500 karakter.

Dokumentasi request body, respons, dan contoh integrasi tersedia pada direktori `docs/`.

## Alur Kerja Sistem

### Presensi Berbasis QR dan Geolocation

```mermaid
sequenceDiagram
    participant A as Asprak
    participant P as Praktikan
    participant API as LabCheckIn API
    participant DB as Firestore

    A->>API: Meminta penerbitan QR
    API->>DB: Validasi Asprak, sesi, kelas, dan laboratorium
    API->>DB: Memperoleh atau membuat QR aktif
    API-->>A: QR payload dan waktu kedaluwarsa

    P->>API: Memvalidasi QR hasil pemindaian
    API->>DB: Validasi QR dan keanggotaan
    API-->>P: Hasil validasi QR

    P->>API: Mengirim QR dan data lokasi
    API->>DB: Validasi QR, keanggotaan, dan lokasi

    alt Presensi valid
        API->>DB: Mencatat presensi dan denda apabila berlaku
        API-->>P: Presensi berhasil
    else Presensi tidak valid
        API-->>P: Respons galat
    end
```

Kode QR memiliki masa berlaku 15 menit. Apabila QR sebelumnya masih aktif, penerbitan QR akan menggunakan kembali payload dan waktu kedaluwarsa yang telah ditetapkan.

Validasi dilakukan kembali dalam transaksi pencatatan presensi untuk memastikan konsistensi data.

Perhitungan denda keterlambatan menggunakan batas toleransi keterlambatan dan nominal denda yang tersimpan pada snapshot kebijakan sesi.

### Penjadwalan Praktikum

```mermaid
flowchart TD
    A["Asprak menentukan jadwal praktikum"]
    B["Memeriksa ketersediaan laboratorium"]
    C{"Laboratorium tersedia?"}
    D["Menolak jadwal yang berkonflik"]
    E["Menjalankan transaksi pembuatan sesi"]
    F["Mencatat reservasi ruangan"]
    G["Sesi berhasil dijadwalkan"]
    H["Mengajukan perubahan jadwal"]
    I["Peninjauan oleh Aslab"]
    J{"Disetujui?"}
    K["Validasi ulang dan perubahan jadwal"]
    L["Mempertahankan jadwal sebelumnya"]

    A --> B --> C
    C -->|Tidak| D
    C -->|Ya| E --> F --> G
    G --> H --> I --> J
    J -->|Ya| K
    J -->|Tidak| L
```

Ketersediaan ruangan diperiksa kembali ketika transaksi penjadwalan dijalankan untuk mencegah konflik reservasi.

Persetujuan perubahan jadwal juga melibatkan validasi ulang terhadap sesi dan jadwal yang diajukan.

### Pembayaran Denda

```mermaid
sequenceDiagram
    participant P as Praktikan
    participant API as LabCheckIn API
    participant DB as Firestore
    participant M as Midtrans Sandbox

    P->>API: Meminta checkout pembayaran
    API->>DB: Validasi kepemilikan dan status denda
    API->>M: Membuat atau memperoleh checkout Snap
    M-->>API: Informasi checkout
    API-->>P: Respons checkout

    P->>M: Melakukan pembayaran
    M->>API: Mengirim notifikasi pembayaran
    API->>M: Memverifikasi status transaksi
    API->>DB: Memperbarui transaksi dan status denda

    P->>API: Meminta status pembayaran
    API-->>P: Status pembayaran terkini
```

Payment service mengelola percobaan pembayaran dan penggunaan kembali checkout yang masih berlaku.

Penerbitan transaksi pengganti dibatasi selama status transaksi sebelumnya belum dapat dipastikan.

Transaksi yang tergantikan diproses melalui background worker untuk rekonsiliasi. Pembayaran ganda dan transaksi yang tidak dapat diselesaikan secara otomatis dicatat untuk peninjauan lebih lanjut.

## Background Workers

API menjalankan dua background worker ketika HTTP server mulai menerima koneksi.

### Notification Worker

Notification worker bertanggung jawab atas pemrosesan pekerjaan notifikasi dan event notifikasi sesi yang tersimpan pada Firestore.

Tanggung jawabnya meliputi:

- Memperoleh registrasi perangkat yang masih berlaku.
- Mengirimkan notifikasi melalui Expo Push Service.
- Mencatat Expo Push Ticket.
- Memeriksa Push Receipt.
- Melakukan percobaan ulang terhadap kegagalan yang memenuhi ketentuan.
- Menghapus registrasi perangkat yang tidak valid.
- Mendistribusikan notifikasi sesi kepada penerima yang memenuhi syarat.

Pengiriman notifikasi bersifat asinkron. Keberhasilan pengiriman permintaan kepada Expo tidak menjamin bahwa notifikasi telah diterima oleh perangkat pengguna.

### Payment Reconciliation Worker

Payment reconciliation worker bertanggung jawab atas pemrosesan checkout yang tergantikan dan memerlukan rekonsiliasi.

Tanggung jawabnya meliputi:

- Memperoleh status transaksi terkini dari Midtrans.
- Melakukan rekonsiliasi checkout yang tergantikan.
- Menutup atau mengakhiri transaksi yang memenuhi ketentuan.
- Mendeteksi pembayaran ganda.
- Menandai transaksi yang memerlukan peninjauan manual.

Worker menggunakan mekanisme lease berbasis Firestore dan jumlah percobaan ulang yang terbatas.

## Integrasi Cloud Firestore

API menggunakan proyek Firebase yang sama dengan aplikasi LabCheckIn.

Koleksi utama yang digunakan meliputi:

| Koleksi | Keterangan |
| --- | --- |
| `users` | Profil dan peran pengguna |
| `classes` | Informasi kelas praktikum |
| `laboratories` | Informasi laboratorium dan konfigurasi geofence |
| `memberships` | Keanggotaan praktikan pada kelas |
| `sessions` | Sesi praktikum |
| `sessions/{sessionId}/participations` | Data presensi dan perizinan |
| `sessions/{sessionId}/qrTokens` | Data token QR aktif |
| `roomBookingLocks` | Koordinasi transaksi reservasi ruangan |
| `sessionScheduleRequests` | Pengajuan perubahan jadwal |
| `fines` | Data denda praktikan |
| `paymentTransactions` | Transaksi pembayaran dan rekonsiliasi |
| `deviceTokenRevocations` | Pencabutan registrasi perangkat |
| `sessionNotificationEvents` | Event distribusi notifikasi sesi |

Selain koleksi tersebut, terdapat dokumen pendukung yang dikelola oleh server untuk registrasi perangkat, reservasi identifier katalog, dan pekerjaan notifikasi.

Firebase Admin SDK tidak dibatasi oleh Firestore Security Rules yang berlaku bagi klien. Oleh karena itu, otorisasi dan validasi aturan bisnis harus diterapkan secara eksplisit pada API.

Firestore Security Rules pada aplikasi klien juga harus mencegah operasi langsung yang dapat melewati validasi terhadap sumber daya yang dikelola server.

Konfigurasi indeks, TTL, dan kebijakan akses harus disesuaikan dengan kebutuhan transaksi dan background worker.

## Format Respons

Sebagian besar endpoint menggunakan format respons berhasil berikut:

```json
{
  "ok": true,
  "data": {}
}
```

Respons galat menggunakan format berikut:

```json
{
  "ok": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid request."
  }
}
```

Beberapa endpoint memiliki struktur respons khusus atau mengembalikan HTTP `204 No Content`.

Endpoint `/health` menggunakan format respons liveness yang terpisah.

### HTTP Status Codes

| Status Code | Keterangan |
| --- | --- |
| `200 OK` | Operasi berhasil |
| `204 No Content` | Operasi berhasil tanpa response body |
| `400 Bad Request` | Permintaan atau masukan tidak valid |
| `401 Unauthorized` | Autentikasi tidak tersedia atau tidak valid |
| `403 Forbidden` | Pengguna tidak memiliki hak akses |
| `404 Not Found` | Sumber daya tidak ditemukan |
| `409 Conflict` | Konflik kondisi sumber daya atau aturan bisnis |
| `413 Payload Too Large` | Ukuran request body melebihi batas |
| `415 Unsupported Media Type` | Tipe konten tidak didukung |
| `429 Too Many Requests` | Jumlah permintaan melebihi batas |
| `500 Internal Server Error` | Galat internal server |
| `503 Service Unavailable` | Layanan yang diperlukan tidak tersedia sementara |

## Keamanan

LabCheckIn API menerapkan beberapa mekanisme keamanan pada sisi server:

- Verifikasi Firebase ID Token dan pencabutan token.
- Otorisasi berdasarkan peran dan sumber daya.
- Validasi request body.
- Transaksi Firestore untuk operasi kritis.
- Pembatasan masa berlaku token QR.
- Verifikasi geofence laboratorium.
- Validasi timestamp dan akurasi lokasi.
- Verifikasi tanda tangan webhook Midtrans.
- Verifikasi status pembayaran pada sisi server.
- CORS berdasarkan daftar origin yang diizinkan.
- HTTP rate limiting.
- Pembatasan alamat jaringan pada mode production.
- Pengelolaan kredensial pada sisi server.

Endpoint `/api/v1` menerima JSON request body dengan ukuran maksimum 16 KiB dan menerapkan rate limit sebesar 120 permintaan per alamat IP per menit per proses.

Registrasi dan penghapusan token perangkat yang terautentikasi juga menerapkan rate limit tambahan sebesar 20 permintaan per pengguna per menit.

Express dikonfigurasi untuk mempercayai hingga dua reverse proxy hop. Konfigurasi reverse proxy harus memastikan bahwa informasi alamat IP klien berasal dari infrastruktur yang tepercaya.

Firebase service account, kredensial Midtrans, Expo access token, payload QR, dan device detachment secret tidak boleh diekspos melalui konfigurasi publik maupun log aplikasi.

## Perintah Pengembangan

| Perintah | Keterangan |
| --- | --- |
| `npm ci` | Menginstal dependensi berdasarkan lockfile |
| `npm run dev` | Menjalankan development server dengan watch mode |
| `npm run build` | Mengompilasi TypeScript menjadi JavaScript |
| `npm start` | Menjalankan hasil kompilasi aplikasi |
| `node --test` | Menjalankan pengujian regresi yang tersedia |

Untuk menjalankan hasil kompilasi aplikasi:

```bash
npm run build
npm start
```

## Pengujian

Repository menyediakan pengujian regresi untuk:

- Perilaku CORS pada API.
- Race condition pada pelepasan registrasi token perangkat.

Pengujian dapat dijalankan menggunakan:

```bash
node --test
```

Pengujian regresi token perangkat memerlukan Firestore Emulator yang sedang berjalan.

Konfigurasikan `FIRESTORE_EMULATOR_HOST` dengan alamat loopback dan port emulator sebelum menjalankan pengujian tersebut.

Konfigurasi Firebase Emulator tidak diperbolehkan ketika `NODE_ENV=production`.

## Deployment

Deployment yang direkomendasikan menggunakan Docker pada Ubuntu VPS dengan Nginx sebagai reverse proxy dan terminasi HTTPS.

```mermaid
flowchart LR
    A["Aplikasi LabCheckIn"]
    B["Nginx :443"]
    C["Docker Container"]
    D["Express :3000"]
    E["Firebase"]
    F["Midtrans Sandbox"]
    G["Expo Push Service"]

    A -->|HTTPS| B
    B -->|Loopback| C
    C --> D
    D --> E
    D --> F
    D --> G
```

Dockerfile menggunakan pendekatan multi-stage build untuk mengompilasi TypeScript dan menghapus development dependencies dari runtime image.

Konfigurasi Docker Compose menyediakan:

- Host networking.
- Loopback-only binding pada mode production.
- Konfigurasi environment saat runtime.
- Pemasangan kredensial Firebase sebagai secret.
- Restart kontainer secara otomatis.
- Health check proses API.
- Logging menggunakan Docker local logging driver.

### Konfigurasi Production

Konfigurasi Docker Compose membutuhkan berkas berikut pada deployment host:

```text
/opt/labcheckin-api/
├── .env
└── serviceAccountKey.json
```

Kredensial service account dipasang ke dalam kontainer saat runtime dan tidak disertakan ke dalam Docker image.

### Menjalankan Kontainer

```bash
docker compose up -d --build
```

### Memeriksa Status Kontainer

```bash
docker compose ps
```

### Memeriksa Log

```bash
docker compose logs -f api
```

### Memeriksa Ketersediaan API

```bash
curl http://127.0.0.1:3000/health
```

Port 3000 harus tetap bersifat privat. Akses publik terhadap API dilakukan melalui reverse proxy dengan HTTPS.

Panduan deployment secara lengkap, termasuk konfigurasi DNS, Nginx, HTTPS, CORS, pembaruan, dan rollback, tersedia pada [Panduan Deployment](docs/deployment.md).

## Catatan Integrasi

- Aplikasi klien menggunakan API origin yang telah dikonfigurasi dan Firebase ID Token untuk endpoint terproteksi.
- Expo Web yang menggunakan origin terpisah memerlukan konfigurasi CORS.
- Firebase Emulator tidak diperbolehkan pada mode production.
- Integrasi Midtrans saat ini menggunakan lingkungan Sandbox.
- Pengiriman push notification memerlukan registrasi perangkat Expo yang valid.
- Firestore Security Rules dan indeks harus kompatibel dengan operasi transaksi dan background worker.
- API ini menangani keputusan peninjauan perizinan. Klasifikasi perizinan berbasis AI berada di luar cakupan repository ini.

## Dokumentasi Tambahan

| Dokumen | Keterangan |
| --- | --- |
| [Dokumentasi API](docs/api.md) | Kontrak API, alur presensi, dan contoh integrasi Expo |
| [Panduan Deployment](docs/deployment.md) | Konfigurasi Ubuntu VPS, Docker, Nginx, HTTPS, dan CORS |
| [Dokumentasi Push Notifications](docs/push-notifications.md) | Registrasi perangkat, peninjauan izin, notifikasi sesi, dan pemrosesan pengiriman |

Apabila dokumentasi integrasi belum mencakup perubahan endpoint terbaru, implementasi pada route dan service terkait dapat digunakan sebagai referensi teknis.

---

**LabCheckIn API** — Layanan backend untuk pengelolaan praktikum laboratorium, presensi, penjadwalan, perizinan, dan pembayaran denda.