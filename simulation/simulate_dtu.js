const fs = require('fs');
const path = require('path');

// Deterministic PRNG (Mulberry32) so results are reproducible
function createRng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rng = createRng(20261222);

function randInt(min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function fmtIso(secOffset) {
  const baseMs = Date.parse('2026-12-22T00:00:00+07:00');
  const d = new Date(baseMs + secOffset * 1000);
  // Format as YYYY-MM-DD HH:mm:ss in UTC+7
  const shifted = new Date(d.getTime() + 7 * 3600 * 1000);
  return shifted.toISOString().replace('T', ' ').slice(0, 19);
}

function fmtDuration(sec) {
  const sign = sec < 0 ? '-' : '';
  const abs = Math.abs(Math.round(sec));
  const h = Math.floor(abs / 3600);
  const m = Math.floor((abs % 3600) / 60);
  const s = abs % 60;
  return `${sign}${h} jam ${m} menit ${s} detik (${sec} dtk)`;
}

const INTERVAL = 10; // Normal interval between device readings (seconds)
const rows = [];

function pushRow(receivedSec, dtuSec, scenario) {
  rows.push({ receivedSec, dtuSec, scenario });
}

let t = 0; // Current wall-clock / received_at reference in seconds

// 1. Normal (150 rows: 1-150)
for (let i = 0; i < 150; i++) {
  const dtu = t;
  const recv = dtu + randInt(0, 2);
  pushRow(recv, dtu, 'normal_awal');
  t += INTERVAL;
}

// 2. Delay kecil ~5 detik (100 rows: 151-250)
for (let i = 0; i < 100; i++) {
  const dtu = t;
  const recv = dtu + randInt(4, 7);
  pushRow(recv, dtu, 'delay_5_detik');
  t += INTERVAL;
}

// 3. Delay sedang acak 30-180 detik (100 rows: 251-350)
for (let i = 0; i < 100; i++) {
  const dtu = t;
  const recv = dtu + randInt(30, 180);
  pushRow(recv, dtu, 'delay_sedang_30_180s');
  t += INTERVAL;
}

// 4. Out-of-order / urutan acak (70 rows: 351-420)
{
  const dtus = [];
  for (let i = 0; i < 70; i++) {
    dtus.push(t + i * INTERVAL);
  }
  // Shuffle in small windows so packets arrive noticeably out of order
  for (let i = 0; i < dtus.length; i += 10) {
    const end = Math.min(i + 10, dtus.length);
    for (let j = end - 1; j > i; j--) {
      const k = i + Math.floor(rng() * (j - i + 1));
      const tmp = dtus[j];
      dtus[j] = dtus[k];
      dtus[k] = tmp;
    }
  }
  for (let i = 0; i < 70; i++) {
    const recv = t + i * INTERVAL + randInt(1, 3);
    pushRow(recv, dtus[i], 'out_of_order');
  }
  t += 70 * INTERVAL;
}

// 5. Delay ekstrem 1 jam, selang-seling dengan data live (50 rows: 421-470)
// Menunjukkan lonjakan delta DTU negatif (-3600s) & positif (+3600s)
for (let i = 0; i < 50; i++) {
  const recv = t + randInt(0, 2);
  if (i % 2 === 0) {
    // Backlog 1 jam lalu (3600 detik)
    pushRow(recv, t - 3600, 'delay_1_jam_backlog');
  } else {
    // Data live normal
    pushRow(recv, t, 'delay_1_jam_live');
  }
  t += INTERVAL;
}

// 6. Burst 100 data delay bersamaan (100 rows: 471-570)
// 100 data dari 30 menit sebelumnya masuk DI DETIK YANG SAMA
{
  const burstReceivedAt = t;
  const burstStartDtu = t - 1800; // 30 menit lalu
  for (let i = 0; i < 100; i++) {
    pushRow(burstReceivedAt, burstStartDtu + i * INTERVAL, 'burst_100_bersamaan');
  }
  t += INTERVAL;
}

// 7. Normal kembali (100 rows: 571-670)
for (let i = 0; i < 100; i++) {
  const dtu = t;
  const recv = dtu + randInt(0, 2);
  pushRow(recv, dtu, 'normal_tengah');
  t += INTERVAL;
}

// 8. True downtime: device mati 45 menit (2700 detik) (50 rows: 671-720)
{
  t += 2700; // Gap nyata 45 menit tanpa data
  for (let i = 0; i < 50; i++) {
    const dtu = t;
    const recv = dtu + randInt(0, 2);
    pushRow(recv, dtu, 'setelah_device_mati_45m');
    t += INTERVAL;
  }
}

// 9. Burst kedua campuran: backlog 2 jam + live bersamaan (100 rows: 721-820)
{
  const burstReceivedAt = t;
  const oldStart = t - 7200; // 2 jam lalu
  for (let i = 0; i < 100; i++) {
    if (i % 5 === 0) {
      // 20 data live ikut masuk di waktu burst
      pushRow(burstReceivedAt, t + i * 2, 'burst_campur_live');
    } else {
      // 80 data backlog dari 2 jam lalu
      pushRow(burstReceivedAt, oldStart + i * INTERVAL, 'burst_campur_delay_2j');
    }
  }
  t += 200;
}

// 10. Delay bertahap / drifting (10s -> 600s) (100 rows: 821-920)
for (let i = 0; i < 100; i++) {
  const dtu = t;
  const driftDelay = Math.round(10 + (590 * i) / 99);
  pushRow(dtu + driftDelay, dtu, 'delay_drifting_10_600s');
  t += INTERVAL;
}

// 11. Normal penutup (80 rows: 921-1000)
for (let i = 0; i < 80; i++) {
  const dtu = t;
  const recv = dtu + randInt(0, 2);
  pushRow(recv, dtu, 'normal_akhir');
  t += INTERVAL;
}

if (rows.length !== 1000) {
  throw new Error(`Expected 1000 rows, got ${rows.length}`);
}

// Sort strictly by received_at (simulating arrival order at server)
rows.sort((a, b) => a.receivedSec - b.receivedSec);

// Compute delta_dtu in arrival order
let sigmaDeltaArrival = 0;
let sigmaPosArrival = 0;
let sigmaNegArrival = 0;
let sigmaAbsArrival = 0;
let negCountArrival = 0;
let zeroCountArrival = 0;
let gapOver60Arrival = 0;
let gapOver60CountArrival = 0;
let maxPosDelta = -Infinity;
let minNegDelta = Infinity;

const scenarioStats = new Map();

const csvLines = [
  'row_num,received_at,dtu,delay_sec,delta_dtu_sec,scenario'
];

for (let i = 0; i < rows.length; i++) {
  const r = rows[i];
  const delaySec = r.receivedSec - r.dtuSec;
  const deltaDtu = i === 0 ? 0 : r.dtuSec - rows[i - 1].dtuSec;

  if (i > 0) {
    sigmaDeltaArrival += deltaDtu;
    if (deltaDtu > 0) sigmaPosArrival += deltaDtu;
    if (deltaDtu < 0) {
      sigmaNegArrival += deltaDtu;
      negCountArrival++;
    }
    if (deltaDtu === 0) zeroCountArrival++;
    sigmaAbsArrival += Math.abs(deltaDtu);
    if (deltaDtu > 60) {
      gapOver60Arrival += deltaDtu;
      gapOver60CountArrival++;
    }
    if (deltaDtu > maxPosDelta) maxPosDelta = deltaDtu;
    if (deltaDtu < minNegDelta) minNegDelta = deltaDtu;
  }

  if (!scenarioStats.has(r.scenario)) {
    scenarioStats.set(r.scenario, {
      count: 0,
      minDelay: Infinity,
      maxDelay: -Infinity,
      sumDelay: 0,
      sumDelta: 0,
      negDeltas: 0,
      maxDelta: -Infinity,
      minDelta: Infinity,
    });
  }
  const st = scenarioStats.get(r.scenario);
  st.count++;
  st.minDelay = Math.min(st.minDelay, delaySec);
  st.maxDelay = Math.max(st.maxDelay, delaySec);
  st.sumDelay += delaySec;
  if (i > 0) {
    st.sumDelta += deltaDtu;
    if (deltaDtu < 0) st.negDeltas++;
    st.maxDelta = Math.max(st.maxDelta, deltaDtu);
    st.minDelta = Math.min(st.minDelta, deltaDtu);
  }

  csvLines.push(
    `${i + 1},${fmtIso(r.receivedSec)},${fmtIso(r.dtuSec)},${delaySec},${deltaDtu},${r.scenario}`
  );
}

// Compute same formula when sorted chronologically by DTU
const sortedByDtu = [...rows].sort((a, b) => a.dtuSec - b.dtuSec);
let sigmaDeltaSorted = 0;
let gapOver60Sorted = 0;
let gapOver60CountSorted = 0;
const bigGapsSorted = [];

for (let i = 1; i < sortedByDtu.length; i++) {
  const d = sortedByDtu[i].dtuSec - sortedByDtu[i - 1].dtuSec;
  sigmaDeltaSorted += d;
  if (d > 60) {
    gapOver60Sorted += d;
    gapOver60CountSorted++;
    bigGapsSorted.push({
      from: fmtIso(sortedByDtu[i - 1].dtuSec),
      to: fmtIso(sortedByDtu[i].dtuSec),
      gapSec: d,
    });
  }
}

const outDir = path.join(__dirname);
fs.mkdirSync(outDir, { recursive: true });
const csvPath = path.join(outDir, 'simulasi_dtu_1000.csv');
fs.writeFileSync(csvPath, csvLines.join('\n') + '\n', 'utf8');

// Print summary report
console.log('=== SIMULASI 1000 BARIS RECEIVED_AT vs DTU ===');
console.log(`CSV disimpan ke: ${csvPath}`);
console.log(`Jumlah baris   : ${rows.length}`);
console.log(`Rentang recv   : ${fmtIso(rows[0].receivedSec)} s/d ${fmtIso(rows[rows.length - 1].receivedSec)}`);
console.log(`Rentang dtu    : ${fmtIso(sortedByDtu[0].dtuSec)} s/d ${fmtIso(sortedByDtu[sortedByDtu.length - 1].dtuSec)}`);
console.log('');
console.log('--- 1) Rumus literal: downtime = Σ(dtu[n] - dtu[n-1]) [urut received_at] ---');
console.log(`Total Σ(delta)          : ${fmtDuration(sigmaDeltaArrival)}`);
console.log(`Cek telescoping         : dtu[1000] - dtu[1] = ${rows[rows.length - 1].dtuSec - rows[0].dtuSec} dtk`);
console.log(`Σ(delta positif)        : ${fmtDuration(sigmaPosArrival)}`);
console.log(`Σ(delta negatif)        : ${fmtDuration(sigmaNegArrival)} (${negCountArrival} kejadian)`);
console.log(`Σ(|delta|)              : ${fmtDuration(sigmaAbsArrival)}`);
console.log(`Delta max (+)           : ${fmtDuration(maxPosDelta)}`);
console.log(`Delta min (-)           : ${fmtDuration(minNegDelta)}`);
console.log(`Delta == 0              : ${zeroCountArrival} kejadian`);
console.log(`Σ(delta > 60 dtk)       : ${fmtDuration(gapOver60Arrival)} (${gapOver60CountArrival} kejadian)`);
console.log('');
console.log('--- 2) Rumus yang sama jika diurutkan kronologis berdasarkan DTU ---');
console.log(`Total Σ(delta) sorted   : ${fmtDuration(sigmaDeltaSorted)}`);
console.log(`Cek dtu_max - dtu_min   : ${sortedByDtu[sortedByDtu.length - 1].dtuSec - sortedByDtu[0].dtuSec} dtk`);
console.log(`Σ(delta > 60 dtk) sorted: ${fmtDuration(gapOver60Sorted)} (${gapOver60CountSorted} kejadian)`);
console.log('Gap > 60 dtk (sorted DTU):');
for (const g of bigGapsSorted) {
  console.log(`  - ${g.from} -> ${g.to} : ${fmtDuration(g.gapSec)}`);
}
console.log('');
console.log('--- 3) Ringkasan per Skenario (urut received_at) ---');
console.log('scenario | n | min_delay | avg_delay | max_delay | sum_delta | neg_deltas | min_delta | max_delta');
for (const [name, st] of scenarioStats.entries()) {
  const avg = (st.sumDelay / st.count).toFixed(1);
  console.log(
    `${name} | ${st.count} | ${st.minDelay}s | ${avg}s | ${st.maxDelay}s | ${st.sumDelta}s | ${st.negDeltas} | ${st.minDelta}s | ${st.maxDelta}s`
  );
}
