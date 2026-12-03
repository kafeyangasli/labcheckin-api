# Dokumentasi API LabCheckIn

LabCheckIn menggunakan **REST API** mandiri berbasis HTTP dengan format **JSON**. Gunakan HTTPS di produksi. Rute presensi dan perubahan sesi memakai awalan `/api/v1`. Registrasi perangkat dan peninjauan izin memakai awalan `/api`. [Kontrak izin dan notifikasi push](push-notifications.md) · [Kontrak buka sesi dan ubah jadwal](push-notifications.md#session-alert-endpoints)

| Lingkungan | Base URL |
| --- | --- |
| Lokal | `http://127.0.0.1:3000` |
| Produksi | `https://api.example.com` sebagai contoh. Ganti dengan domain API tim. |

## Autentikasi

Setelah pengguna masuk melalui Firebase Auth, ambil ID token dengan `user.getIdToken()`. Kirim header `Authorization: Bearer <firebase-id-token>` untuk setiap permintaan ke rute yang memerlukan autentikasi. API mengambil UID dari token yang telah diverifikasi. [Dokumentasi Firebase ID token](https://firebase.google.com/docs/auth/admin/verify-id-tokens)

## Endpoint yang tersedia

### GET /health

Rute publik untuk memeriksa apakah proses API merespons. Permintaan dapat dikirim langsung tanpa isi atau token.

**Respons `200 OK`**

```json
{"status":"ok"}
```

### GET /api/v1/auth/me

Mengembalikan UID pengguna yang sudah terautentikasi. Permintaan hanya memerlukan header `Authorization`.

**Respons `200 OK`**

```json
{"ok":true,"data":{"uid":"firebase-uid"}}
```

### POST /api/v1/sessions/availability

Coordinator atau Asisten yang ditugaskan pada kelas aktif dapat memeriksa jadwal dengan bearer Firebase dan `Content-Type: application/json`. Kirim `classId`, `startsAt`, `endsAt`, serta salah satu dari `labId` atau `room`. Gunakan `labId` untuk memilih laboratorium aktif, atau `room` untuk pencocokan nama persis pada data lama. Waktu memakai UTC ISO 8601 dengan milidetik. Sesi yang bersebelahan tidak bertabrakan.

Untuk membaca sesi tersimpan, Express menerima Firestore Timestamp, milidetik Unix dalam bentuk angka, tanggal ISO tanpa jam (UTC), dan waktu ISO dengan zona eksplisit atau string UTC kanonis. Jadwal lama yang tidak dapat ditafsirkan dengan pasti atau memiliki interval tidak valid menghasilkan `409 CONFLICT` jika menghalangi pemeriksaan pemesanan ruang. Pembacaan ini tidak mengubah tanggal yang tersimpan.

```json
{"classId":"class123","labId":"lab123","startsAt":"2026-12-02T02:00:00.000Z","endsAt":"2026-12-02T04:00:00.000Z"}
```

Respons `200` berupa `{"ok":true,"data":{"available":true}}`. Pemeriksaan tidak memesan ruangan. Respons tidak menyertakan detail pemesanan kelas lain.

### POST /api/v1/sessions

Gunakan autentikasi dan format waktu yang sama. Hanya coordinator yang membuat sesi; Asisten hanya dapat mengusulkan perubahan jadwal sesi yang belum dibuka. Kirim tepat `classId`, `labId`, `title`, `timeZone`, `startsAt`, `endsAt`, dan `requestId`. `requestId` harus terdiri dari 16–128 karakter `A–Z`, `a–z`, `0–9`, `_`, atau `-`. Simpan ID itu bersama permintaan sampai hasilnya diketahui. Ulangi dengan ID dan data yang sama jika respons hilang. Perubahan data memerlukan ID baru.

Respons `200` berupa `{"ok":true,"data":{"sessionId":"<id>"}}`. Ulangan yang cocok mengembalikan ID yang sama. Pemakaian ulang ID untuk data lain atau jadwal yang bertabrakan menghasilkan `409 CONFLICT`. Laboratorium yang hilang atau tidak aktif menghasilkan `409 LAB_UNAVAILABLE`. API mengambil label `room` dari laboratorium, menyalin toleransi dan denda dari kelas, lalu membuat sesi berstatus `not_open` dalam transaksi pemesanan yang sama.

Pembuatan dan pengubahan jadwal melalui Express memakai penguncian ruangan yang sama. Coordinator membuat sesi baru. PATCH `/api/v1/sessions/:sessionId/schedule` oleh Asisten membuat permintaan berstatus `pending` dan tidak langsung mengubah sesi; Asisten hanya dapat mengusulkan perubahan `labId`, `startsAt`, dan `endsAt`. Coordinator mengambil daftar permintaan melalui GET `/api/v1/sessions/schedule-requests`, lalu memutuskan melalui POST `/api/v1/sessions/schedule-requests/:requestId/decision` dengan JSON `{ "decision": "approved" }` atau `{ "decision": "rejected" }`. Persetujuan memeriksa ulang sesi, ruang, dan bentrok jadwal secara transaksional. Sesi yang sudah dibuka tidak dapat dipindahkan. Endpoint buka sesi tetap khusus Asisten yang ditugaskan; penutupan tetap memakai alur Firestore yang ada. [Kontrak ubah jadwal](push-notifications.md#session-alert-endpoints)

GET `/api/v1/sessions/:sessionId/schedule` tersedia bagi Asprak yang saat ini ditugaskan. Respons `data` berisi `{ requestId, status, stale }` untuk permintaan yang masih menunggu, atau keputusan terakhir jika tidak ada permintaan yang menunggu. Nilai `null` berarti belum ada permintaan untuk sesi tersebut. Asprak dapat memuat ulang status berdasarkan ID sesi setelah respons pengiriman tidak pasti. `stale` menandai bahwa prasyarat sesi, penugasan, jadwal, atau ruang sudah berubah. Pemeriksaan ini tidak mengubah status tersimpan atau menggantikan pemeriksaan bentrok saat persetujuan.

Pembukaan sesi, penerbitan/pemulihan QR, validasi QR, dan check-in memerlukan sesi serta kelas yang aktif dan laboratorium tertaut yang aktif dengan geofence valid. Pembukaan sesi dan operasi QR menanggapi konfigurasi laboratorium yang tidak dapat digunakan dengan `409 LAB_UNAVAILABLE`. Check-in mempertahankan `503 SERVICE_UNAVAILABLE` untuk kondisi tersebut.

Aslab dapat menonaktifkan laboratorium meskipun ada sesi terjadwal atau terbuka. Penonaktifan tidak menutup sesi secara otomatis. Asprak yang ditugaskan menutup sesi secara manual, dan waktu selesai terjadwal tidak menutup sesi. Selama laboratorium nonaktif, operasi presensi untuk sesi yang tertaut tetap ditolak. Keterlambatan dihitung dari waktu mulai terjadwal dengan masa toleransi sesi.

`DELETE /api/v1/laboratories/:labId` menghapus laboratorium dan semua permintaan `pending` yang mengusulkan lab itu dalam satu transaksi. Permintaan yang sudah disetujui atau ditolak tetap tersimpan. Referensi dari kelas, sesi, denda, atau transaksi pembayaran tetap menghalangi penghapusan. Permintaan yang kehilangan prasyarat karena penonaktifan lab atau perubahan lain tetap menunggu keputusan Aslab.

### Pengelolaan kelas dan laboratorium oleh Aslab

Gunakan `POST /api/v1/classes` dan `POST /api/v1/laboratories` untuk membuat data. Respons `200` berisi `{ ok: true, data: { classId } }` atau `{ ok: true, data: { labId } }`. Gunakan `PATCH /api/v1/classes/:classId` dan `PATCH /api/v1/laboratories/:labId` untuk mengubah data. Respons sukses adalah `204`. Data lab mengirim `latitude` dan `longitude` sebagai pasangan angka. Pada perubahan lab, `capacity: null` dan `description: null` menghapus field opsional tersebut.

Kode kelas unik di antara kelas aktif. Geotag unik di antara lab aktif. Kedua perbandingan mengabaikan kapitalisasi dan spasi di tepi. Express memeriksa data aktif lama yang belum memiliki reservasi dan menyimpan reservasi serta perubahan data dalam satu transaksi. Bentrok menghasilkan `409 CONFLICT`. Arsip kelas, penonaktifan lab, dan penghapusan lab melepaskan reservasi milik record itu. Duplikat lama tetap tersimpan untuk ditinjau Aslab.

Rilis versi API, aplikasi, dan Firestore Rules yang sesuai secara terkoordinasi. Rules membatasi pembuatan katalog dan perubahan identifier atau status ke API. Klien lama yang masih menulis perubahan tersebut langsung ke Firestore perlu diperbarui.

### POST /api/v1/attendance/qr/issue

Menerbitkan QR untuk asisten yang saat ini ditugaskan pada kelas. Sesi dan kelas harus aktif, dengan status sesi `open`.

**Permintaan** dengan header `Authorization` dan `Content-Type: application/json`. Isi JSON hanya memuat `sessionId` bertipe `string`, sesuai ID dokumen sesi di Firestore.

```json
{"sessionId":"session123"}
```

**Respons `200 OK`**

```json
{
  "sessionId": "session123",
  "qrPayload": "{\"v\":1,\"sessionId\":\"session123\",\"token\":\"<token-acak>\"}",
  "expiresAt": "2026-11-20T10:15:00.000Z",
  "validForMs": 900000
}
```

Gunakan `qrPayload` langsung sebagai teks QR. Di dalamnya terdapat versi payload `v`, ID sesi, dan token. `expiresAt` memakai format ISO 8601 dalam UTC. Gunakan `validForMs`, sisa waktu dari Firestore dalam milidetik, untuk membatasi tampilan QR. Field ini tersedia untuk penerbitan dan pemulihan, termasuk saat token aktif dipakai ulang. Pemulihan mengembalikan `204` jika tidak ada QR yang masih berlaku. QR pengganti yang diterbitkan berlaku 15 menit. Hindari mencatat `qrPayload` ke log.

### POST /api/v1/attendance/qr/validate

Memeriksa QR dan kelayakan mahasiswa dalam satu transaksi baca saja di Firestore. QR harus cocok dengan sesi yang diminta, sesuai dengan token aktif, dan belum kedaluwarsa menurut waktu server Firestore.

API menggunakan UID dari Firebase Auth. Profil pengguna harus memiliki `role` dan `requestedRole` bernilai `student`. Sesi dan kelas harus ada dan aktif, sesi harus berstatus `open`, dan keanggotaan aktif harus cocok dengan UID mahasiswa dan kelas. Perubahan penugasan asisten tidak mengubah keanggotaan mahasiswa.

**Permintaan** dengan header `Authorization` dan `Content-Type: application/json`. Kirim tepat dua properti bertipe `string`. Ambil `sessionId` dari halaman presensi dan kirim teks mentah hasil pemindaian kamera sebagai `qrPayload`.

```json
{
  "sessionId": "session123",
  "qrPayload": "{\"v\":1,\"sessionId\":\"session123\",\"token\":\"<token-acak>\"}"
}
```

**Respons `200 OK`** dengan header `Cache-Control: no-store`.

```json
{"ok":true,"data":{"sessionId":"session123","qrVerified":true}}
```

`qrVerified: true` mengonfirmasi kredensial QR dan kelayakan mahasiswa untuk sesi tersebut. Validasi lokasi dan pencatatan presensi merupakan bagian dari alur check-in.

### POST /api/v1/attendance/check-in

**Permintaan** dengan header `Authorization` dan `Content-Type: application/json`. Kirim ID sesi dari halaman presensi, teks QR asli dari kamera, dan lokasi perangkat. Semua angka lokasi pada contoh hanya menunjukkan format permintaan.

```json
{
  "sessionId": "session123",
  "qrPayload": "{\"v\":1,\"sessionId\":\"session123\",\"token\":\"<token-acak>\"}",
  "location": {"latitude": 0, "longitude": 0, "accuracyMeters": 12.5, "capturedAt": 1796097600000}
}
```

API mengambil UID mahasiswa dari Firebase Auth, memverifikasi QR dan keanggotaan, lalu memeriksa radius pada `laboratories/{labId}` yang dirujuk oleh `sessions.labId`. Referensi yang hilang atau laboratorium yang tidak aktif menghasilkan `503 SERVICE_UNAVAILABLE`. Tautkan sesi lama yang masih dipakai ke laboratorium yang sudah diverifikasi sebelum rilis. Nama ruang dan laboratorium bawaan kelas tidak dipakai untuk memeriksa lokasi.

`capturedAt` adalah waktu fix lokasi dalam milidetik Unix dan diwajibkan secara default. Batas usia default adalah 60 detik dan selisih waktu ke depan maksimum 10 detik. Batas akurasi default 50 meter berlaku juga jika kompatibilitas lama diaktifkan dengan `CHECK_IN_REQUIRE_CAPTURED_AT=false`. Fix yang tidak memenuhi syarat menghasilkan `422 LOCATION_UNAVAILABLE`. Fix yang valid tetapi berada di luar radius menghasilkan `403 OUTSIDE_GEOFENCE`. Batas dapat disetel dengan `CHECK_IN_MAX_LOCATION_AGE_MS`, `CHECK_IN_MAX_LOCATION_FUTURE_SKEW_MS`, dan `CHECK_IN_MAX_LOCATION_ACCURACY_METERS`. Koordinat, timestamp, dan akurasi berasal dari klien.

Untuk menentukan keterlambatan dan nominal denda, API memakai `gracePeriodMinutes` dan `fineAmount` yang disalin dari kelas saat sesi dibuat. Untuk sesi lama, API menyalin nilai kebijakan yang belum tersimpan dari kelas saat check-in berhasil.

**Respons `200 OK`** dengan header `Cache-Control: no-store`. API menyimpan waktu check-in berdasarkan waktu Firestore dan mengembalikan `checkedInAt` dalam format ISO 8601 UTC.

```json
{"ok":true,"data":{"sessionId":"session123","status":"present","attendanceStatus":"on_time","lateMinutes":0,"fineId":null,"checkedInAt":"2026-11-20T12:00:00.000Z"}}
```

## Respons galat

Gunakan status HTTP dan `error.code` untuk menentukan tindakan di aplikasi.

```json
{
  "ok": false,
  "error": {
    "code": "SESSION_CLOSED",
    "message": "The session is closed."
  }
}
```

| HTTP | `error.code` | Arti |
| --- | --- | --- |
| 400 | `INVALID_JSON`, `INVALID_REQUEST`, `VALIDATION_ERROR` | JSON, isi permintaan, atau `sessionId` tidak valid. |
| 400 | `QR_INVALID` | QR tidak valid, sudah digantikan, atau tidak cocok dengan token aktif. |
| 400 | `QR_SESSION_MISMATCH` | QR berasal dari sesi lain. |
| 401 | `UNAUTHENTICATED` | ID token tidak dikirim atau ditolak. |
| 403 | `FORBIDDEN` | Pengguna tidak berwenang menerbitkan QR atau profilnya tidak memenuhi syarat sebagai mahasiswa untuk validasi QR. |
| 403 | `NOT_ENROLLED`, `OUTSIDE_GEOFENCE` | Keanggotaan mahasiswa tidak cocok atau tidak aktif, atau lokasi di luar radius. |
| 404 | `NOT_FOUND` | Rute, sesi, atau kelas tidak ditemukan. |
| 409 | `SESSION_NOT_OPEN`, `SESSION_CLOSED` | Sesi belum dibuka atau sudah ditutup. |
| 409 | `SESSION_ARCHIVED`, `CLASS_ARCHIVED`, `LAB_UNAVAILABLE`, `CONFLICT` | Sesi, kelas, atau laboratorium tidak aktif, atau jadwal maupun ID permintaan pembuatan bertabrakan. |
| 410 | `QR_EXPIRED` | Masa berlaku QR telah habis. |
| 413 | `PAYLOAD_TOO_LARGE` | Isi JSON melebihi 16 KiB. |
| 415 | `UNSUPPORTED_MEDIA_TYPE`, `UNSUPPORTED_ENCODING` | Tipe konten atau encoding tidak didukung. |
| 422 | `LOCATION_UNAVAILABLE` | Lokasi perangkat hilang atau perlu diambil ulang. |
| 429 | `RATE_LIMITED` | Batas permintaan tercapai. Periksa header `Retry-After`. |
| 500 | `INTERNAL_ERROR` | Terjadi galat pada server. |
| 503 | `SERVICE_UNAVAILABLE` | Verifikasi Firebase Auth tidak tersedia, atau konfigurasi lokasi, waktu mulai, atau kebijakan keterlambatan/denda belum valid. |

Rute `/api/v1` dibatasi 120 permintaan per menit per IP yang dilihat API.

## Contoh Expo dengan TypeScript

Panggil fungsi ini setelah asisten masuk dan membuka sesi. Tampilkan QR dari `qrPayload` setelah respons sukses. [Panduan Firebase di Expo](https://docs.expo.dev/guides/using-firebase/)

```ts
import type { User } from "firebase/auth";

type ResponsQr = { sessionId: string; qrPayload: string; expiresAt: string; validForMs: number };

async function terbitkanQr(baseUrl: string, user: User, sessionId: string): Promise<ResponsQr> {
  const idToken = await user.getIdToken();
  const response = await fetch(`${baseUrl}/api/v1/attendance/qr/issue`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${idToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ sessionId }),
  });

  const hasil = await response.json().catch(() => null);
  if (!response.ok || !hasil) {
    throw new Error(hasil?.error?.code ?? `HTTP_${response.status}`);
  }
  return hasil as ResponsQr;
}
```

## Status integrasi

- Jika respons check-in terputus, cocokkan hasil dengan partisipasi di Firestore sebelum mengirim ulang. `409 ALREADY_CHECKED_IN` berarti presensi sudah tercatat. Validasi QR bersifat baca saja. Permintaan ulang QR aktif mempertahankan token dan masa berlaku.
- Untuk Expo Web pada origin terpisah, tambahkan origin frontend ke `CORS_ALLOWED_ORIGINS`. Express menangani preflight dan mengekspos header `Date` agar kode browser dapat membacanya. [Konfigurasi CORS](deployment.md#cors)

Riwayat pembayaran memakai `paymentTransactions.createdAt` sebagai waktu pembuatan transaksi dan `paidAt` sebagai waktu pelunasan jika tersedia. Penulisan transaksi baru menggunakan Firestore Timestamp. Rekap Aslab saat ini memilih transaksi berdasarkan `createdAt` dan menampilkan `duplicateSettlementOf` serta `reconciliationStatus` tanpa menyertakan token Snap atau tautan checkout. Riwayat Praktikan tidak menerima penanda internal ini.

### Rekonsiliasi Midtrans Sandbox

Snap dapat menerima percobaan lain dengan order yang sama setelah satu metode ditolak. API memakai kembali checkout yang masih berlaku dan menahan penerbitan order pengganti sampai Midtrans mengonfirmasi kedaluwarsa transaksi atau penutupan halaman Snap beserta status transaksi yang sesuai. Status Core API `404` bisa terjadi sebelum pengguna memilih metode. Dalam kondisi itu API hanya dapat menerbitkan ulang Snap dengan order pending yang sama. Selama status order lama belum jelas, checkout mengembalikan `409 PAYMENT_PENDING`. [Percobaan pembayaran Snap](https://docs.midtrans.com/docs/snap-advanced-feature) · [Kedaluwarsa Snap](https://docs.midtrans.com/reference/expire-a-snap-session)

Untuk data lama, order sebelumnya yang belum dikonfirmasi juga menahan checkout. Jika order lama melunasi denda, API menjadwalkan rekonsiliasi order aktif yang tergantikan dan menandai denda dengan `paymentReconciliationRequired`. Pekerja memeriksa status terbaru, menutup halaman Snap dan meminta kedaluwarsa transaksi yang masih menunggu jika diperlukan, lalu memverifikasi kembali status dari Midtrans. Pertahankan indeks satu field `paymentTransactions.reconcileAfter`. Setelah delapan percobaan tanpa kepastian, order ditandai `reconciliationStatus: "manual_review"`. Jika kedua order terverifikasi sukses, order kedua menyimpan `duplicateSettlementOf` dan denda tetap menunjuk ke order sukses yang pertama tercatat. Tim keuangan menangani pengembalian dana berdasarkan catatan Midtrans. [Cancel a Snap Session](https://docs.midtrans.com/reference/cancel-a-snap-session) · [Expire Transaction](https://docs.midtrans.com/reference/expire-transaction)

### Kebijakan partisipasi untuk check-in

Check-in memakai satu dokumen di `sessions/{sessionId}/participations/{studentId}`, dengan ID mahasiswa dari Firebase Auth. Hasil berikut berlaku setelah verifikasi lokasi lolos.

| Dokumen partisipasi saat check-in | Hasil |
| --- | --- |
| Dokumen belum ada | Buat dokumen `kind: "attendance"` secara transaksional. |
| Izin berstatus `rejected` dan kehadiran belum tercatat | Tambahkan `attendanceCreatedAt`, `attendanceUpdatedAt`, dan `attendanceCheckedInAt` ke dokumen izin yang sama. Riwayat izin tetap tersimpan. |
| Kehadiran sudah tercatat, termasuk pada izin yang ditolak | `409 ALREADY_CHECKED_IN`. |
| Izin masih menunggu atau disetujui | `409 PARTICIPATION_CONFLICT`. |

### Penulisan presensi dan cutover sesi

Klien mencatat presensi melalui endpoint check-in. Versi `PPK_Mobile_7/firestore.rules` di repositori hanya mengizinkan praktikan membuat partisipasi `kind: "leave"` dan tidak mengizinkan klien memperbarui partisipasi. Peninjauan izin menggunakan endpoint Express. Verifikasi bahwa rules yang diterapkan di Firebase sesuai sebelum rilis. [Kontrak peninjauan izin](push-notifications.md#api-contract)

Rules di repositori menolak pembuatan sesi langsung dari klien Firestore. Aslab membuat sesi melalui `POST /api/v1/sessions`. Asprak yang ditugaskan membuka sesi melalui Express serta menutup atau mengarsipkan sesi melalui perubahan status yang diizinkan Rules. Saat rilis, verifikasi bahwa Rules yang terpasang sesuai dengan repositori. `CHECK_IN_REQUIRE_CAPTURED_AT` aktif secara default. Hapus nilai `false` dari konfigurasi rilis jika pernah dipakai untuk kompatibilitas klien lama.
