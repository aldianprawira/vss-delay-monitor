const {
  INSERT_CHUNK_SIZE,
  FLUSH_INTERVAL_MS,
  TRAFFIC_FLUSH_INTERVAL_MS,
  ACTION_DEVICE_DATA,
} = require("./config");
const { writerPool, withTransaction } = require("./db");
const {
  stats,
  ingest,
  drainBuffer,
  requeueRecords,
  getBufferSize,
  drainTrafficCounter,
  restoreTrafficCounter,
} = require("./state");
const { createLogger, createThrottledLogger } = require("./logger");

const log = createLogger("writer");
const logFlushErr = createThrottledLogger(log.error, 10000);
const logTrafficErr = createThrottledLogger(log.error, 15000);
const SLOW_FLUSH_MS = 500;

function buildValuesClause(rowCount, colCount) {
  const rows = [];
  for (let i = 0; i < rowCount; i++) {
    const base = i * colCount;
    const cols = [];
    for (let c = 1; c <= colCount; c++) cols.push(`$${base + c}`);
    rows.push(`(${cols.join(",")})`);
  }
  return rows.join(",");
}

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

const toRecordParams = (r) => [
  r.deviceId,
  r.deviceName,
  r.dtu,
  r.receivedAt,
  r.delayMs,
  r.ignition,
  r.hasLocation,
];

function collapseLatestByDevice(batch) {
  const map = new Map();
  for (const r of batch) {
    const cur = map.get(r.deviceId);
    if (!cur) {
      map.set(r.deviceId, { ...r });
      continue;
    }
    const maxReceived =
      r.receivedAt > cur.receivedAt ? r.receivedAt : cur.receivedAt;
    // Out-of-order packets can arrive later with an older dtu; keep telemetry from the newest dtu while tracking latest receipt.
    if (r.dtu >= cur.dtu) Object.assign(cur, r);
    cur.receivedAt = maxReceived;
  }
  return [...map.values()];
}

const IS_FRESHER_DTU = "EXCLUDED.last_dtu >= device_latest_state.last_dtu";
const UPSERT_LATEST_SQL_TAIL = `
  ON CONFLICT (device_id) DO UPDATE SET
    last_received = GREATEST(device_latest_state.last_received, EXCLUDED.last_received),
    device_name   = CASE WHEN ${IS_FRESHER_DTU} THEN EXCLUDED.device_name ELSE device_latest_state.device_name END,
    last_dtu      = GREATEST(device_latest_state.last_dtu, EXCLUDED.last_dtu),
    delay_ms      = CASE WHEN ${IS_FRESHER_DTU} THEN EXCLUDED.delay_ms ELSE device_latest_state.delay_ms END,
    ignition      = CASE WHEN ${IS_FRESHER_DTU} THEN EXCLUDED.ignition ELSE device_latest_state.ignition END,
    has_location  = CASE WHEN ${IS_FRESHER_DTU} THEN EXCLUDED.has_location ELSE device_latest_state.has_location END,
    updated_at    = now()`;

async function insertBatch(batch) {
  await withTransaction(writerPool, async (client) => {
    for (const part of chunkArray(batch, INSERT_CHUNK_SIZE)) {
      await client.query(
        `INSERT INTO device_delay_history
           (device_id, device_name, dtu, received_at, delay_ms, ignition, has_location)
         VALUES ${buildValuesClause(part.length, 7)}`,
        part.flatMap(toRecordParams),
      );
    }

    for (const part of chunkArray(
      collapseLatestByDevice(batch),
      INSERT_CHUNK_SIZE,
    )) {
      await client.query(
        `INSERT INTO device_latest_state
           (device_id, device_name, last_dtu, last_received, delay_ms, ignition, has_location)
         VALUES ${buildValuesClause(part.length, 7)}
         ${UPSERT_LATEST_SQL_TAIL}`,
        part.flatMap(toRecordParams),
      );
    }

    // Re-registered hardware may receive a new device_id while keeping its device_name; prune stale ghost entries after 24h.
    await client.query(`
      DELETE FROM device_latest_state d1
      USING device_latest_state d2
      WHERE d1.device_name IS NOT NULL
        AND d1.device_name = d2.device_name
        AND d1.device_id <> d2.device_id
        AND d1.last_received < d2.last_received
        AND d1.last_received < now() - interval '1 day'
    `);
  });
}

// Exclude missing-partition errors (23514) from row rejection so records are requeued until partition maintenance runs.
const isRowValidationError = (err) =>
  /^(22|23)/.test(err.code || "") && !/no partition/i.test(err.message || "");

let lastWriteError = null;

async function writeBatchWithIsolation(batch) {
  try {
    await insertBatch(batch);
    stats.written += batch.length;
    return [];
  } catch (err) {
    if (!isRowValidationError(err)) {
      lastWriteError = err;
      return batch;
    }
    if (batch.length === 1) {
      stats.rejected++;
      log.error(
        `Database rejected record (device=${batch[0].deviceId}, delay=${batch[0].delayMs}ms): ${err.message}`,
      );
      return [];
    }
    // Bisect the batch to isolate and discard malformed records without losing valid siblings.
    const mid = batch.length >> 1;
    const leftUnwritten = await writeBatchWithIsolation(batch.slice(0, mid));
    if (leftUnwritten.length > 0) return leftUnwritten.concat(batch.slice(mid));
    return writeBatchWithIsolation(batch.slice(mid));
  }
}

let isFlushingBuffer = false;
let flushOutageStartedAt = null;

async function flushBuffer() {
  if (isFlushingBuffer || getBufferSize() === 0) return;
  isFlushingBuffer = true;
  const startedAt = Date.now();
  const batch = drainBuffer();
  let unwritten;
  try {
    unwritten = await writeBatchWithIsolation(batch);
  } catch (err) {
    lastWriteError = err;
    unwritten = batch;
  } finally {
    isFlushingBuffer = false;
  }

  const durationMs = Date.now() - startedAt;
  if (unwritten.length === 0) {
    ingest.lastFlushOkAt = Date.now();
    if (flushOutageStartedAt !== null) {
      const outageSec = Math.round((Date.now() - flushOutageStartedAt) / 1000);
      log.info(
        `DB write recovered after ${outageSec}s outage (flushed ${batch.length} rows in ${durationMs}ms).`,
      );
      flushOutageStartedAt = null;
    } else if (durationMs > SLOW_FLUSH_MS) {
      log.warn(
        `Slow flush: ${durationMs}ms (${batch.length} rows, buffer=${getBufferSize()})`,
      );
    }
    return;
  }

  if (flushOutageStartedAt === null) {
    flushOutageStartedAt = Date.now();
  }
  requeueRecords(unwritten);
  ingest.lastFlushErrorAt = Date.now();
  ingest.lastFlushError = lastWriteError?.message || "unknown";
  logFlushErr(
    `Failed to write batch; requeued ${unwritten.length} records (buffer=${getBufferSize()}): ${ingest.lastFlushError}`,
  );
}

let isFlushingTraffic = false;
let ingestStatusTableReady = false;

async function ensureIngestStatusTable() {
  if (ingestStatusTableReady) return;
  await writerPool.query(`
    CREATE TABLE IF NOT EXISTS ingest_status_minute (
      bucket_start TIMESTAMPTZ PRIMARY KEY,
      ws_state     TEXT NOT NULL,
      data_count   INTEGER NOT NULL DEFAULT 0,
      last_error   TEXT
    )
  `);
  ingestStatusTableReady = true;
}

async function writeTrafficSnapshot(snapshot) {
  const bucketStart = new Date(Math.floor(Date.now() / 60000) * 60000);
  const dataCount = Number(snapshot[ACTION_DEVICE_DATA]) || 0;
  const wsState = ingest.wsState || "disconnected";
  const lastError = wsState !== "connected" ? ingest.lastError || null : null;

  await ensureIngestStatusTable();
  await withTransaction(writerPool, async (client) => {
    for (const [action, count] of Object.entries(snapshot)) {
      await client.query(
        `INSERT INTO action_traffic_history (action, count, bucket_start)
         VALUES ($1, $2, $3)
         ON CONFLICT (action, bucket_start)
         DO UPDATE SET count = action_traffic_history.count + EXCLUDED.count`,
        [action, count, bucketStart],
      );
    }

    await client.query(
      `INSERT INTO ingest_status_minute (bucket_start, ws_state, data_count, last_error)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (bucket_start) DO UPDATE SET
         data_count = ingest_status_minute.data_count + EXCLUDED.data_count,
         ws_state   = CASE
                        WHEN ingest_status_minute.data_count + EXCLUDED.data_count > 0 THEN 'connected'
                        ELSE EXCLUDED.ws_state
                      END,
         last_error = CASE
                        WHEN EXCLUDED.last_error IS NOT NULL THEN EXCLUDED.last_error
                        ELSE ingest_status_minute.last_error
                      END`,
      [bucketStart, wsState, dataCount, lastError],
    );
  });
}

async function flushTraffic() {
  if (isFlushingTraffic) return;
  const snapshot = drainTrafficCounter();

  // Always flush even when snapshot is empty so ingest_status_minute distinguishes
  // server downtime (missing row) from WS disconnection and silent upstream VSS.
  isFlushingTraffic = true;
  try {
    await writeTrafficSnapshot(snapshot);
  } catch (err) {
    if (Object.keys(snapshot).length > 0) {
      restoreTrafficCounter(snapshot);
    }
    logTrafficErr("Failed to flush traffic counters (will retry):", err.message);
  } finally {
    isFlushingTraffic = false;
  }
}

function startWriterLoops() {
  setInterval(flushBuffer, FLUSH_INTERVAL_MS);
  setInterval(flushTraffic, TRAFFIC_FLUSH_INTERVAL_MS);
}

module.exports = { startWriterLoops };
