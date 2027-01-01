const {
  ROLLUP_MINUTE_RETENTION_DAYS,
  EXCLUDED_DEVICE_LIKE_PATTERNS,
} = require("./config");
const { apiPool, writerPool } = require("./db");
const { createLogger } = require("./logger");

const log = createLogger("fleet-trend");
const SNAPSHOT_INTERVAL_MS = 5 * 60 * 1000;
let tableReady = false;

async function ensureFleetTrendTable() {
  if (tableReady) return;
  await writerPool.query(`
    CREATE TABLE IF NOT EXISTS fleet_status_snapshot (
      bucket_start  TIMESTAMPTZ PRIMARY KEY,
      total_devices INTEGER NOT NULL DEFAULT 0,
      ls_lt_1h      INTEGER NOT NULL DEFAULT 0,
      ls_1_6h       INTEGER NOT NULL DEFAULT 0,
      ls_gt_6h      INTEGER NOT NULL DEFAULT 0,
      ign_on        INTEGER NOT NULL DEFAULT 0,
      ign_off       INTEGER NOT NULL DEFAULT 0,
      loc_valid     INTEGER NOT NULL DEFAULT 0,
      loc_invalid   INTEGER NOT NULL DEFAULT 0
    )
  `);
  tableReady = true;
}

async function captureFleetSnapshot() {
  try {
    await ensureFleetTrendTable();
    const bucketStart = new Date(
      Math.floor(Date.now() / SNAPSHOT_INTERVAL_MS) * SNAPSHOT_INTERVAL_MS,
    );

    await writerPool.query(
      `WITH latest AS (
         SELECT DISTINCT ON (COALESCE(device_name, device_id))
           last_received,
           ignition,
           has_location
         FROM device_latest_state
         WHERE cardinality($2::text[]) = 0
            OR NOT (COALESCE(device_name, '') ILIKE ANY($2::text[]))
         ORDER BY COALESCE(device_name, device_id),
                  last_received DESC,
                  last_dtu DESC
       )
       INSERT INTO fleet_status_snapshot (
         bucket_start, total_devices, ls_lt_1h, ls_1_6h, ls_gt_6h,
         ign_on, ign_off, loc_valid, loc_invalid
       )
       SELECT
         $1::timestamptz,
         COUNT(*)::integer,
         COUNT(*) FILTER (WHERE EXTRACT(EPOCH FROM (now() - last_received)) * 1000 < 3600000)::integer,
         COUNT(*) FILTER (
           WHERE EXTRACT(EPOCH FROM (now() - last_received)) * 1000 >= 3600000
             AND EXTRACT(EPOCH FROM (now() - last_received)) * 1000 < 21600000
         )::integer,
         COUNT(*) FILTER (WHERE EXTRACT(EPOCH FROM (now() - last_received)) * 1000 >= 21600000)::integer,
         COUNT(*) FILTER (WHERE ignition = 1)::integer,
         COUNT(*) FILTER (WHERE ignition = 0)::integer,
         COUNT(*) FILTER (WHERE has_location = 1)::integer,
         COUNT(*) FILTER (WHERE has_location = 0)::integer
       FROM latest
       ON CONFLICT (bucket_start) DO UPDATE SET
         total_devices = EXCLUDED.total_devices,
         ls_lt_1h      = EXCLUDED.ls_lt_1h,
         ls_1_6h       = EXCLUDED.ls_1_6h,
         ls_gt_6h      = EXCLUDED.ls_gt_6h,
         ign_on        = EXCLUDED.ign_on,
         ign_off       = EXCLUDED.ign_off,
         loc_valid     = EXCLUDED.loc_valid,
         loc_invalid   = EXCLUDED.loc_invalid`,
      [bucketStart, EXCLUDED_DEVICE_LIKE_PATTERNS],
    );
  } catch (err) {
    log.error("Failed to capture fleet snapshot:", err.message);
  }
}

async function pruneFleetSnapshots() {
  try {
    await ensureFleetTrendTable();
    await writerPool.query(
      `DELETE FROM fleet_status_snapshot
       WHERE bucket_start < now() - make_interval(days => $1)`,
      [ROLLUP_MINUTE_RETENTION_DAYS],
    );
  } catch (err) {
    log.error("Failed to prune fleet snapshots:", err.message);
  }
}

async function getFleetTrend(rangeKey = "24h") {
  const hours = rangeKey === "7d" ? 168 : 24;
  try {
    await ensureFleetTrendTable();
    const { rows } = await apiPool.query(
      `SELECT
         bucket_start,
         total_devices,
         ls_lt_1h,
         ls_1_6h,
         ls_gt_6h,
         ign_on,
         ign_off,
         loc_valid,
         loc_invalid
       FROM fleet_status_snapshot
       WHERE bucket_start >= now() - make_interval(hours => $1)
       ORDER BY bucket_start ASC`,
      [hours],
    );
    return rows;
  } catch (err) {
    if (err.code === "42P01") return [];
    throw err;
  }
}

async function startFleetTrendCollector() {
  try {
    await ensureFleetTrendTable();
  } catch (err) {
    log.error("Failed to initialize fleet trend table:", err.message);
  }
  captureFleetSnapshot();
  pruneFleetSnapshots();
  setInterval(captureFleetSnapshot, SNAPSHOT_INTERVAL_MS);
  setInterval(pruneFleetSnapshots, 6 * 60 * 60 * 1000);
  log.info("Fleet trend collector active (interval=5m).");
}

module.exports = {
  getFleetTrend,
  startFleetTrendCollector,
};
