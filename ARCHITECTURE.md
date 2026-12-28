# Arsitektur & Mekanisme Kerja `delay-monitor`

Dokumen ini menjelaskan arsitektur, alur data, skema database, mekanisme perhitungan **downtime (Rule Transjakarta)**, deteksi outage, scheduler, serta daftar **edge case** pada aplikasi `delay-monitor` (VSS Monitoring).

### Topologi Production (2 VM RHEL)
| Role | IP Address | Keterangan |
|---|---|---|
| **VM App** | `10.49.192.13` (`xpjdighbbapp01`) | Service `delay-monitor.service` (`systemd`, `User=delaymon`, `/usr/bin/node server.js`). Path: `/opt/delay-monitor/app`. Env: `/etc/delay-monitor.env`. |
| **VM DB** | `10.49.102.14` (`xpjdighbbdb01`) | PostgreSQL 16.15 (`postgresql-16.service`). DB: `delaymon` (owner: `delaymon`). Data dir: `/var/lib/pgsql/16/data`. |

---

## 1. Gambaran Umum Arsitektur

```mermaid
flowchart LR
  VSS["VSS WebSocket<br/>(action 80003)"] --> ING["src/ingestor.js<br/>Parse &amp; Validasi"]
  ING -->|"enqueueRecord()"| BUF["src/state.js<br/>In-Memory Buffer &amp; Traffic Counter"]
  BUF -->|"flushBuffer (1s)"| WR["src/writer.js<br/>Batch Insert / Upsert"]
  BUF -->|"flushTraffic (10s)"| WR
  WR --> DB[("PostgreSQL<br/>(writerPool)")]

  MAINT["src/maintenance.js<br/>Partition &amp; Retention"] --> DB
  DT["src/dailyDowntime.js<br/>Rule TJ + Cross-Day Stitch"] --> DB
  EMAIL["src/dailyEmail.js<br/>SVG→PNG + XLSX + SMTP"] --> DT

  DB -->|"apiPool"| API["src/routes.js<br/>Express REST API"]
  API --> UI["public/*.html<br/>Dashboard Web"]
```

### Pemetaan File Utama

| File | Peran |
|---|---|
| `server.js` | Entry point Express, start ingestor, maintenance partisi, writer loop, scheduler Daily Downtime (`00:02 WIB`), dan scheduler Daily Email. |
| `src/config.js` | Seluruh konfigurasi environment, konstanta interval, retensi, timeout, dan SMTP. |
| `src/logger.js` | Logger terpusat (timestamp WIB, level, tag modul, opsi JSON, dan throttled logger untuk mencegah spam error). |
| `src/db.js` | Dua connection pool terpisah: `writerPool` (`max: 3`) untuk tulis ingest agar tidak terhambat query dashboard, dan `apiPool` (`max: 8`) untuk read API. Mendukung `pg_cancel_backend` saat HTTP request dibatalkan client. |
| `src/state.js` | Buffer in-memory (`MAX_BUFFER_RECORDS = 50,000`), counter traffic per `action`, statistik 1 menit, dan state kesehatan WebSocket/DB. |
| `src/ingestor.js` | Login HTTP + cache token (`.auth-cache.json`), koneksi WebSocket (dukungan proxy), app heartbeat (`80009`), ping/pong watchdog, dan parser payload `80003`. |
| `src/writer.js` | Flush batch record ke PostgreSQL (dengan isolasi baris invalid / bisect), prune ghost `device_id`, dan heartbeat `ingest_status_minute`. |
| `src/maintenance.js` | Menjalankan fungsi DB `maintain_history_partitions` setiap 1 jam, recovery otomatis `device_delay_history_default`, dan retensi otomatis `ingest_status_minute` (90 hari). |
| `src/dailyDowntime.js` | Perhitungan downtime harian & bulanan single-pass (Rule TJ), stitching lintas hari, clamping ≤ 24 jam, breakdown per jam, deteksi outage infra/upstream, snapshot cache, dan scheduler backfill berurutan tengah malam. |
| `src/dailyEmail.js` | Generate laporan email harian (KPI, grafik SVG→PNG via `@resvg/resvg-js`, lampiran Excel 2 sheet) dan kirim via SMTP. |
| `src/routes.js` | REST API untuk kesehatan sistem, live device, state & history device, traffic, daily/monthly downtime, preview & kirim email. |
| `public/format.js` | Definisi kategori **`Last Seen`** (`< 1h`, `1-6h`, `> 6h`), kategori delay legacy, dan helper format durasi (dipakai bersama backend & frontend). |

---

## 2. Ekstraksi & Validasi Payload VSS

Hanya pesan WebSocket dengan `action === "80003"` yang diparsing untuk disimpan ke tabel telemetri. Semua `action` lain tetap dihitung jumlahnya per menit di `action_traffic_history`.

| Field Internal | Sumber Payload VSS | Aturan Validasi / Transformasi |
|---|---|---|
| `deviceId` | `payload.deviceID` | Wajib ada, dikonversi ke `String`. Jika kosong → pesan ditolak (`stats.invalid++`). |
| `deviceName` | `payload.ext?.deviceName` | Opsional (`null` jika tidak ada). |
| `dtu` | `payload.dtu` | Wajib ada, di-parse sebagai timezone `Asia/Jakarta` (`DEVICE_TZ`). |
| `receivedAt` | Waktu server | `Date.now()` saat pesan WS diterima. |
| `delayMs` | Nilai turunan | `receivedAt - dtuEpoch` (ms). Disimpan di DB, tetapi tidak lagi ditampilkan di halaman Live Monitoring / Device Details. |
| `ignition` | `payload.basic?.key` | `"1"` / `1` / `true` → `1`; `"0"` / `0` / `false` → `0`; selain itu / kosong → `NULL`. |
| `hasLocation` | `payload.location` | `1` hanya jika `latitude` & `longitude` angka valid (`-90..90`, `-180..180`) dan **bukan `(0, 0)`**; selain itu `0`. |

> **Catatan:** Field `nodeID` (`node_id`) sudah **dihapus** dari pipeline karena tidak pernah dipakai di query, API, maupun dashboard.

---

## 3. Skema Database PostgreSQL

| Tabel | Jenis | Fungsi & Kolom Kunci |
|---|---|---|
| `device_delay_history` | Partitioned table (per hari `received_at`) | Raw telemetri per paket (`device_id`, `device_name`, `dtu`, `received_at`, `delay_ms`, `ignition`, `has_location`). Retensi default: **7 hari** (`HISTORY_RETENTION_DAYS`, minimal 2). |
| `device_latest_state` | State table (1 baris per `device_id`) | Status terakhir per device (`device_id`, `device_name`, `last_dtu`, `last_received`, `delay_ms`, `ignition`, `has_location`, `updated_at`). Upsert menjaga nilai dari `last_dtu` paling baru. |
| `delay_rollup_minute` | Legacy (tidak ditulis lagi) | Sisa tabel rollup lama dari `Daily Summary`; tidak lagi di-upsert oleh `writer.js`. |
| `delay_rollup_device_10m` | Legacy (tidak ditulis lagi) | Sisa tabel rollup lama dari `Daily Summary`; tidak lagi di-upsert oleh `writer.js`. |
| `action_traffic_history` | Time-series | Jumlah pesan per `action` per menit (`action`, `bucket_start`, `count`). |
| `ingest_status_minute` | Heartbeat (auto-create) | 1 baris per menit (`bucket_start`, `ws_state`, `data_count`, `last_error`) untuk membedakan **server/DB down**, **WS down**, dan **VSS diam**. Retensi otomatis: 90 hari (`ROLLUP_MINUTE_RETENTION_DAYS`). |
| `daily_downtime_snapshots` | Snapshot JSONB (auto-create) | Cache hasil **Daily Downtime** per tanggal (`summary_date`, `captured_at`, `data`), mencakup `totals`, `devices`, `hourly`, dan `outages`. |
| `device_downtime_daily_tail` | Boundary state (auto-create) | Menyimpan titik valid terakhir per device per hari (`summary_date`, `device_id`, `last_dtu`, `last_ignition`) agar sambungan lintas hari tetap akurat melewati retensi raw 7 hari. |
| `daily_email_logs` | Audit log (auto-create) | Mencegah pengiriman email produksi ganda pada tanggal yang sama (`report_date`, `sent_at`, `recipients`, `status`). |

---

## 4. Mekanisme Ingest, Buffering & Penulisan

1. **Autentikasi & Koneksi WS (`src/ingestor.js`)**:
   - Token & `pid` disimpan ke `.auth-cache.json` dan di-refresh proaktif sebelum kedaluwarsa (`TOKEN_TTL_MS - TOKEN_REFRESH_MARGIN_MS`).
   - Cooldown login `5 menit` untuk mencegah spam ke endpoint login.
   - Watchdog memeriksa dua kondisi:
     - Tidak ada aktivitas WS (`message`/`pong`) > `WS_ACTIVITY_TIMEOUT_MS` (default `45s`) → terminate & reconnect.
     - Koneksi terbuka tapi tidak ada data `80003` > `WS_DATA_SILENCE_RECONNECT_MS` (default `180s`) → reconnect.
   - Reconnect pertama setelah koneksi sehat berjalan langsung (`0ms`), lalu exponential backoff (`5s` → maks `60s` + jitter).
2. **Buffer & Flushing (`src/state.js` & `src/writer.js`)**:
   - Data masuk ke buffer in-memory dan di-flush setiap **`1 detik`** (`FLUSH_INTERVAL_MS`).
   - Chunk size `5,000` baris (`5,000 × 7 kolom = 35,000` parameter, aman di bawah batas `65,535` PostgreSQL).
   - Jika terjadi error validasi baris (kode `22xxx`/`23xxx` selain `no partition`), batch di-**bisect** (dibagi dua rekursif) agar baris invalid dibuang tanpa mengorbankan baris valid lain.
   - Jika error non-validasi (mis. DB putus atau partisi belum dibuat), batch dikembalikan ke depan buffer (`requeueRecords`).
   - Jika buffer melebihi `50,000` record, 10% data terlama di-drop untuk mencegah kehabisan memori.
3. **Pembersihan Ghost Device**:
   - Saat flush, baris lama di `device_latest_state` dengan `device_name` sama tetapi `device_id` berbeda dihapus otomatis jika `last_received` lebih lama dari 1 hari (menangani hardware yang diregistrasi ulang).
4. **Heartbeat & Traffic (`flushTraffic`, tiap `10 detik`)**:
   - Selalu menulis 1 baris ke `ingest_status_minute` **meskipun tidak ada pesan masuk**.
   - Jika ada data `80003` di menit tersebut, `ws_state` dipastikan `'connected'`.

---

## 5. Mekanisme Perhitungan Downtime (Rule Transjakarta)

Konstanta interval normal: **`TJ_INTERVAL_SEC = 5`** (5 detik).

### Prinsip Perhitungan (Sama di Backend & Device Details)
1. **Baca semua baris hari target (1× scan ke `tmp_dd_all`) & buat penanda sesi `off_epoch`**:
   - `off_epoch` bertambah `+1` setiap kali ada baris **`ignition IS DISTINCT FROM 1`**, **termasuk jika `has_location = 0`**.
   - Baris `ignition = 1` dengan `has_location = 0` **tidak** menaikkan `off_epoch`, sehingga durasi tanpa GPS valid saat mesin menyala tetap terhitung sebagai downtime.
2. **Filter `ignition = 1 AND has_location = 1`, lalu `LAG(dtu)` per `(device_id, off_epoch)`**:
   - Diurutkan berdasarkan `ORDER BY dtu ASC, received_at ASC`.
   - Begitu ada baris `OFF` (meskipun GPS invalid), `off_epoch` berubah sehingga `prev_dtu` kembali `NULL` — **durasi parkir tidak pernah salah terhitung sebagai downtime**.
3. **Di [device.html](file:///d:/Coding/delay-monitor/public/device.html)**: `analyzeHistory()` melakukan `prevValid = null` pada setiap baris `!isOn(r.ignition)` **sebelum** memeriksa `has_location`.
4. **Rumus per pasangan titik**:
   - `gap_sec = dtu - eff_prev_dtu` (dalam detik)
   - **`incident`**: `+1` jika `gap_sec > 5`
   - **`downtime_sec`**:
     ```sql
     LEAST(
       GREATEST(EXTRACT(EPOCH FROM (dtu - GREATEST(eff_prev_dtu, $day_start))), 0),
       GREATEST(EXTRACT(EPOCH FROM (dtu - eff_prev_dtu)) - 5, 0)
     )
     ```
   - Dalam hari yang sama, rumus ini sama persis dengan `GREATEST(gap_sec - 5, 0)`.
   - Jika `eff_prev_dtu` berasal dari hari sebelumnya (`rn_valid_on = 1 AND off_epoch = 0`), durasi **dibatasi mulai `00:00` hari target** sehingga downtime harian **tidak pernah melebihi 24 jam**.
   - Selisih negatif (mis. karena *clock drift* lintas hari) menghasilkan `0s` & `0` incident (bukan `ABS`).
5. **Stitching Lintas Hari (`src/dailyDowntime.js`)**:
   - Untuk baris valid ON pertama tiap device pada tanggal `D` (`rn_valid_on = 1 AND off_epoch = 0`), `eff_prev_dtu` & `eff_prev_ignition` diambil dari `device_downtime_daily_tail` (titik terakhir sebelum `D`), digabung dengan data raw `device_delay_history` (tanpa filter `has_location`) jika lebih baru.
   - Setiap akhir hari (scheduler `00:02 WIB` atau saat snapshot tanggal lampau dibuat), titik terakhir (termasuk `OFF` tanpa GPS) disimpan ke `device_downtime_daily_tail`.
6. **Agregasi, Caching & Optimasi**:
   - **Daily Downtime**: single-pass via `tmp_dd_all` → `tmp_dd_stitched`, `hourly` (`00:00` – `23:00 WIB`) dibagi **proporsional ke setiap jam yang dilewati**, dan `noDataDevices` disimpan terpisah untuk tab **`No Data All Day`**.
   - **In-flight deduplication & flag DDL**: `tablesReady` mencegah DDL berulang pada `writerPool`, dan `inFlightByDate` mencegah double-compute paralel untuk tanggal yang sama.
   - **Backfill Scheduler**: `startDailyDowntimeScheduler()` mengecek dan membuat snapshot secara berurutan dari tanggal terlama (dalam retensi) hingga kemarin agar `device_downtime_daily_tail` tidak bolong (timeout khusus backfill `180s`). `getPreviousTailPoints()` melewati scan raw jika tail kemarin sudah tersedia, dan hanya memindai window sempit sejak tail terakhir saat backfill.
   - **Monthly Downtime**: menjumlahkan seluruh snapshot `daily_downtime_snapshots` dalam bulan `YYYY-MM` (cepat tanpa scan raw).
   - **Device Details**: menghitung langsung dari `/api/devices/:id/history` (difilter berdasarkan `dtu`, dengan batas `received_at` untuk partition pruning) sesuai rentang waktu terpilih (default `24h`, atau `?from=&to=` dari Daily Downtime).
   - **Distribusi Downtime** (`Daily Downtime` & `Daily Email`): disederhanakan menjadi 3 kelas (`< 1h`, `1-6h`, `> 6h`), selaras dengan kategori `Last Seen`.
   - **API `/api/devices`**: dilengkapi micro-cache `2.5s` + in-flight deduplication. Endpoint legacy `/api/devices/:id/stats` sudah dihapus.

---

## 6. Mekanisme Deteksi Outage (Membedakan Server vs WS vs VSS)

Di `src/dailyDowntime.js` (`computeIngestOutages`), setiap menit dalam rentang hari (dimulai dari menit pertama `ingest_status_minute` terisi, dan mengecualikan menit yang sedang berjalan) diklasifikasikan:

| Kondisi pada `ingest_status_minute` | Klasifikasi | Arti |
|---|---|---|
| Tidak ada baris (`bucket_start IS NULL`) | `serverDownMin` | Server `delay-monitor` mati / restart / DB tidak dapat dijangkau |
| Ada baris, `ws_state <> 'connected'`, `data_count = 0` | `wsDownMin` | Server hidup, tetapi koneksi WebSocket ke VSS putus / gagal auth |
| Ada baris, `ws_state = 'connected'`, `data_count = 0` | `vssSilentMin` | Server hidup & WS terhubung, tetapi upstream VSS tidak mengirim `80003` |
| `data_count > 0` | Normal | Data masuk normal |

Jika `totalAffectedMin > 0`, banner peringatan otomatis muncul di **Daily Downtime**, KPI **Monthly Downtime**, dan **Daily Email**.

---

## 7. Halaman Dashboard & Kategori

Kategori **`Last Seen`** di `public/format.js`:
- **`< 1h`** (`0` – `3,600,000 ms`, hijau)
- **`1-6h`** (`3,600,000` – `21,600,000 ms`, kuning/amber)
- **`> 6h`** (`> 21,600,000 ms`, merah)

| Halaman | File | Fungsi Utama |
|---|---|---|
| **Overview** | `public/index.html` | KPI (`Total devices`, `Last seen > 6h`, `Total devices ignition ON`), pie `Last seen distribution` & `Ignition distribution`, tabel `Top 20 longest-silent`, dan matrix clickable `Last Seen vs Ignition`. |
| **Traffic** | `public/traffic.html` | Volume pesan WS per `action` dan waktu idle terakhir. |
| **Live Monitoring** | `public/devices.html` | Daftar seluruh device (`Device`, `Device ID`, `Ignition`, `Location`, `Last Seen` + badge, `Last DTU`), default sort `last_received ASC`, filter URL-synced (`q`, `ignition`, `location`, `stale`), `Clear`, dan Export Excel. |
| **Device Details** | `public/device.html` | Status live (`Last Seen`, `Ignition`, `Location`), default `24h`, KPI (`Total downtime`, `Incidents`, `Longest downtime`, `GPS valid rate`), `Status timeline strip`, `Downtime per hour/bucket`, pie `Location quality`, dan 2 tab (`Incidents` \| `All Events`) + Export Excel. |
| **Daily Downtime** | `public/daily-downtime.html` | Rekap downtime harian (Rule TJ) + banner outage infra, `Hourly downtime`, `Top 10 devices`, `Downtime distribution`, tabel sortable + Export Excel. |
| **Monthly Downtime** | `public/monthly-downtime.html` | Agregasi snapshot bulanan, `Daily trend` (toggle `Downtime \| Incidents`, klik batang drill-down ke `/daily-downtime.html?date=...`), `Top 10 devices`, tabel bulanan + Export Excel 2 sheet. |

---

## 8. Daftar Edge Case & Penanganannya

| # | Edge Case | Risiko Jika Tidak Ditangani | Penanganan Saat Ini |
|---|---|---|---|
| 1 | **`payload.dtu` kosong / `undefined`** | `dayjs.tz(undefined)` menghasilkan waktu sekarang sehingga `delayMs` palsu `0ms`. | Ditolak eksplisit di `parseDeviceMessage()` (`stats.invalid++`). |
| 2 | **`payload.basic.key` bernilai di luar `0`/`1`** | Nilai aneh masuk ke DB dan merusak statistik/badge ignition. | `parseIgnition()` hanya mengembalikan `1`, `0`, atau `NULL`. |
| 3 | **Koordinat GPS `(0, 0)` (*Null Island*)** | Dianggap lokasi valid padahal device belum lock satelit. | `parseHasLocation()` mengembalikan `0` untuk `(0, 0)`, nilai kosong, non-numerik, atau di luar rentang bumi. |
| 4 | **`ignition = 1`, kirim data, tapi `has_location = 0`** | Posisi kendaraan hilang di peta tetapi tidak terhitung downtime. | Filter `WHERE has_location = 1` sebelum `LAG()`, sehingga durasi tanpa GPS valid ikut menjadi downtime. |
| 5 | **Filter `ignition = 1` sebelum `LAG()`** | Jeda kendaraan parkir (`OFF`) 2 jam salah terhitung sebagai downtime. | `LAG(dtu)` dan `LAG(ignition)` diambil **tanpa filter `ignition`**; hanya dihitung jika `prev_ignition = 1` **dan** `ignition = 1`. |
| 6 | **Selisih negatif (`gap - 5s < 0`)** | Mengurangi/memotong total downtime asli di jam lain. | Dibungkus `GREATEST(..., 0)`. |
| 7 | **Out-of-order packets & duplikat `dtu`** | Paket susulan bisa membuat `dtu - prev_dtu` negatif atau *false incident* jika diurutkan berdasar `received_at`. | Diurutkan berdasarkan `ORDER BY dtu ASC, received_at ASC`; selisih duplikat `dtu` menghasilkan `gap = 0s` (`downtime = 0s`, `incident = 0`). |
| 8 | **Kendaraan `OFF` tanpa satu pun titik `has_location = 1` selama parkir** | `prev_ignition` pada titik valid sebelum parkir masih `1`, sehingga durasi parkir berpotensi ikut terhitung. | **Diselesaikan** — `tmp_dd_all` membaca semua baris dan menaikkan `off_epoch` pada setiap `ignition IS DISTINCT FROM 1` (termasuk `has_location = 0`). `LAG` dipartisi per `(device_id, off_epoch)` dan `device.html` mereset `prevValid = null` sebelum cek `has_location`. |
| 9 | **Gap lintas hari / multi-hari (> 24 jam)** | (a) Tanpa stitching: gap `25 Des → 28 Des` hilang semua. (b) Dengan stitching tanpa clamp: 1 hari menampilkan `64h`. | Diselesaikan dengan `device_downtime_daily_tail` + clamp `GREATEST(eff_prev_dtu, $day_start)` sehingga downtime harian **selalu ≤ 24 jam**. |
| 10 | **Device tidak kirim data sama sekali seharian** | Tidak ada baris di `device_delay_history`, sehingga tidak muncul di `Daily Downtime`. | Ditampilkan di tab terpisah **`No Data All Day`** pada `Daily Downtime` (diambil dari `device_latest_state`), tanpa mencampuri angka Rule TJ. |
| 11 | **Retensi raw `device_delay_history` hanya 7 hari** | Query bulanan langsung ke tabel raw gagal untuk hari ke-8 dst. | Disimpan permanen per hari di `daily_downtime_snapshots` & `device_downtime_daily_tail` oleh scheduler `00:02 WIB`. |
| 12 | **Perbedaan batas waktu `Daily Downtime` vs `Device Details`** | Total 24h bisa berbeda tipis jika satu memakai `dtu` dan satunya `received_at`. | **Diselesaikan** — `/api/devices/:id/history` sekarang juga memfilter berdasarkan `dtu` (dengan batas `received_at` untuk partition pruning) dan mengurutkan `dtu ASC, received_at ASC`. |
| 13 | **Server / WS / VSS mati** | Semua device yang sedang `ON` mencatat downtime serentak padahal tidak mati di lapangan. | `ingest_status_minute` membedakan 3 penyebab outage dan menampilkan banner peringatan di Daily Downtime, Monthly Downtime, dan Daily Email. |
| 14 | **Rollout pertama `ingest_status_minute` & menit berjalan** | Menit sebelum fitur aktif dan menit yang belum selesai bisa memunculkan *false alarm* `serverDownMin`. | `generate_series` dimulai dari `MIN(bucket_start)` dan dibatasi sampai menit penuh sebelumnya (`floor(now / 60000) * 60000`). |
| 15 | **Buffer penuh saat DB outage panjang** | Memori Node.js habis (OOM). | `enforceBufferLimit()` memangkas 10% headroom saat > `50,000` record (`stats.dropped`). |
| 16 | **Partisi harian belum tersedia (error `23514`)** | Record dianggap invalid lalu dibuang permanen. | `isRowValidationError()` mengecualikan pesan `no partition`, sehingga batch di-requeue sampai `maintenance.js` membuat partisi. |
| 17 | **Re-registrasi hardware dengan `device_id` baru** | Muncul duplikat *ghost device* dengan `device_name` sama. | `writer.js` menghapus `device_latest_state` lama yang `last_received` > 1 hari, dan `/api/devices` memakai `DISTINCT ON (COALESCE(device_name, device_id))`. |
| 18 | **Snapshot lama tanpa field `hourly` / `outages`** | UI crash atau salah menampilkan data. | `daily-downtime.html` & `dailyEmail.js` menangani field kosong secara defensif dengan fallback array 24 jam & pesan info. |
| 19 | **Query dashboard berat / user pindah halaman** | Koneksi `apiPool` tertahan lama. | `withTransaction` memasang `statement_timeout` dan memanggil `pg_cancel_backend` saat HTTP request di-abort. |
| 20 | **Perubahan `node_id` / `ignition` / `has_location` di DB** | App baru gagal insert jika kolom belum ditambah atau masih `NOT NULL`. | Urutan rollout wajib: **Tambah kolom dulu → deploy app baru → baru drop kolom lama**. |
| 21 | **Chart.js toggle metric & skala waktu (`Downtime` ↔ `Incidents`)** | Closure callback lama terkunci pada metric awal (`7s`) dan sumbu Y masih menyimpan `suggestedMax` / `stepSize` lama (`0 – 86,400`), atau menampilkan tick desimal (`16m 40s`). | Callback membaca state metric langsung, chart di-destroy sebelum render ulang saat toggle, dan sumbu waktu memakai helper `computeNiceTimeAxis()` (kelipatan base-60). |

---

## 9. Sistem Logging (`src/logger.js`)

Seluruh modul backend memakai helper `createLogger(tag)` tanpa dependency berat tambahan.

### Format & Konfigurasi Env
- **Default (`LOG_FORMAT=text`)**:
  ```text
  2026-12-28 23:10:06.929 [INFO ] [server] Config: tz=Asia/Jakarta retention=7d ...
  2026-12-28 23:10:22.742 [INFO ] [ingestor] First data packet received (stream active).
  ```
- **JSON (`LOG_FORMAT=json`)**: satu baris JSON `{ ts, level, tag, msg }` (siap di-ingest ke Loki/ELK/GCP Logging).
- **`LOG_LEVEL`**: `debug` \| `info` *(default)* \| `warn` \| `error`. Gunakan `LOG_LEVEL=debug` untuk melihat timing detail langkah `prevTail` dan query SQL di `dailyDowntime.js`.

### Perilaku Logging Penting
| Modul | Yang Dicatat |
|---|---|
| `server` | Startup summary konfigurasi non-rahasia (`tz`, `retention`, `ingestLogRetention`, `proxy`, `email`, `logLevel`). |
| `state` | `1m stats` lengkap dengan breakdown alasan invalid (`json`, `shape`, `deviceId`, `dtu`, `parseError`) dan peringatan *buffer overflow* (throttled 10s). |
| `ingestor` | Sukses login, `Auth OK`, `First data packet received`, `code`/`reason`/`uptime` saat WS disconnect, serta error `ws.on("message")` (throttled 15s + jumlah `+N suppressed`). |
| `writer` | Peringatan **slow flush** (`> 500ms`), error flush/traffic (throttled 10s/15s), serta log **DB write recovery** lengkap dengan durasi outage. |
| `daily-dt` | Durasi pembuatan snapshot (`ms`), jumlah `devices`, `noData`, `incidents`, `downtimeSec`, serta tanggal spesifik saat terjadi error. |
| `maintenance` | Hasil pembuatan/drop partisi, recovery default partition, dan error prune `ingest_status_minute`. |
| `daily-email` | Status aktif/nonaktif scheduler dan hasil pengiriman email. |
