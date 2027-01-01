const express = require("express");
const dayjs = require("dayjs");
const utc = require("dayjs/plugin/utc");
const timezone = require("dayjs/plugin/timezone");

dayjs.extend(utc);
dayjs.extend(timezone);

const {
  DEVICE_TZ,
  HEALTH_DATA_STALE_MS,
  MAX_BUFFER_RECORDS,
  isExcludedDeviceName,
} = require("./config");
const {
  apiPool,
  isDatabaseReachable,
} = require("./db");
const {
  getOrGenerateDailyDowntime,
  getMonthlyDowntime,
} = require("./dailyDowntime");
const { getFleetTrend } = require("./fleetTrend");
const {
  renderDailyEmailPreview,
  sendDailySummaryEmail,
} = require("./dailyEmail");
const {
  ingest,
  trafficCumulative,
  getBufferSize,
} = require("./state");

const DEVICES_CACHE_TTL_MS = 2500;
let devicesCache = null;
let devicesCacheAt = 0;
let devicesInFlight = null;

const router = express.Router();

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch((err) => {
    if (err?.status === 400) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  });

const RANGE_MINUTES = {
  "5m": 5,
  "15m": 15,
  "30m": 30,
  "1h": 60,
  "3h": 180,
  "6h": 360,
  "12h": 720,
  "24h": 1440,
  "2d": 2880,
  "7d": 10080,
};

function parseTimestamp(value) {
  if (value === undefined || value === null || value === "") return null;
  const numeric = Number(value);
  const date = Number.isFinite(numeric) ? new Date(numeric) : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function getTimeWindow(req) {
  const fromParam = parseTimestamp(req.query.from);
  const toParam = parseTimestamp(req.query.to);
  if (fromParam || toParam) {
    const to = toParam || new Date();
    const from = fromParam || new Date(to.getTime() - 3600000);
    return from <= to ? { from, to } : { from: to, to: from };
  }
  const minutes = RANGE_MINUTES[req.query.range] || RANGE_MINUTES["1h"];
  const to = new Date();
  const from = new Date(to.getTime() - minutes * 60000);
  return { from, to };
}

function computeHealth(dbReachable) {
  const now = Date.now();
  const ageSince = (timestamp) => (timestamp ? now - timestamp : null);
  const problems = [];
  const warnings = [];

  const wsConnected = ingest.wsState === "connected";
  const lastActiveDataRef = Math.max(
    ingest.connectedAt || 0,
    ingest.lastDataAt || 0,
  );
  const silentForMs = wsConnected ? now - lastActiveDataRef : null;
  const bufferSize = getBufferSize();

  if (!wsConnected) problems.push("ws_disconnected");
  else if (silentForMs > HEALTH_DATA_STALE_MS) problems.push("no_data");

  if (!dbReachable) problems.push("db_unreachable");
  if (
    ingest.lastFlushErrorAt &&
    ingest.lastFlushErrorAt > (ingest.lastFlushOkAt || 0)
  ) {
    problems.push("db_write_failing");
  }
  if (bufferSize > MAX_BUFFER_RECORDS * 0.5) warnings.push("buffer_high");

  const isDown = problems.some((p) =>
    ["ws_disconnected", "no_data", "db_unreachable"].includes(p),
  );
  const status = isDown
    ? "down"
    : problems.length || warnings.length
      ? "degraded"
      : "ok";

  return {
    status,
    trusted: problems.length === 0,
    problems,
    warnings,
    checkedAt: new Date(now).toISOString(),
    uptimeSec: Math.round(process.uptime()),
    ws: {
      state: ingest.wsState,
      lastMessageAgeMs: ageSince(ingest.lastMessageAt),
      lastDataAgeMs: ageSince(ingest.lastDataAt),
      silentForMs,
      reconnects: ingest.reconnects,
      lastError: ingest.lastError,
    },
    db: {
      reachable: dbReachable,
      lastFlushOkAgeMs: ageSince(ingest.lastFlushOkAt),
      lastFlushError: ingest.lastFlushError,
    },
    buffer: { size: bufferSize, max: MAX_BUFFER_RECORDS },
  };
}

// Liveness probe excludes DB checks because restarting the container cannot recover a database outage.
router.get("/healthz", (req, res) => res.send("ok"));

// Return HTTP 200 by default so the dashboard can parse the payload; external monitors can pass ?strict=1 for 503.
router.get(
  "/api/health",
  asyncHandler(async (req, res) => {
    const health = computeHealth(await isDatabaseReachable());
    if (req.query.strict === "1" && !health.trusted) res.status(503);
    res.json(health);
  }),
);

router.get(
  "/api/devices",
  asyncHandler(async (req, res) => {
    const now = Date.now();
    if (devicesCache && now - devicesCacheAt < DEVICES_CACHE_TTL_MS) {
      return res.json(devicesCache);
    }
    if (!devicesInFlight) {
      devicesInFlight = apiPool
        .query(`
          SELECT DISTINCT ON (COALESCE(device_name, device_id)) *
          FROM device_latest_state
          ORDER BY COALESCE(device_name, device_id),
                   last_received DESC,
                   last_dtu DESC
        `)
        .then(({ rows }) => {
          const filtered = rows.filter(
            (r) => !isExcludedDeviceName(r.device_name),
          );
          filtered.sort((a, b) => Number(b.delay_ms) - Number(a.delay_ms));
          devicesCache = filtered;
          devicesCacheAt = Date.now();
          return filtered;
        })
        .finally(() => {
          devicesInFlight = null;
        });
    }
    res.json(await devicesInFlight);
  }),
);

router.get(
  "/api/devices/:id/state",
  asyncHandler(async (req, res) => {
    const { rows } = await apiPool.query(
      `SELECT device_id, device_name, last_dtu, last_received, ignition, has_location
       FROM device_latest_state
       WHERE device_id = $1
       LIMIT 1`,
      [req.params.id],
    );
    res.json(rows[0] || null);
  }),
);

router.get(
  "/api/devices/:id/history",
  asyncHandler(async (req, res) => {
    const { from, to } = getTimeWindow(req);
    const { rows } = await apiPool.query(
      `SELECT dtu, received_at, ignition, has_location
       FROM device_delay_history
       WHERE device_id = $1
         AND dtu >= $2
         AND dtu <= $3
         -- Keep received_at bounded so PostgreSQL prunes irrelevant partitions.
         AND received_at >= $2::timestamptz - interval '1 hour'
         AND received_at <= $3::timestamptz + interval '1 day'
       ORDER BY dtu ASC, received_at ASC`,
      [req.params.id, from, to],
    );

    if (req.query.includePrev !== "1") {
      return res.json(rows);
    }

    // Mirror src/dailyDowntime.js cross-day stitching by fetching the last known point before `from`.
    let prevPoint = null;
    const prevDateStr = dayjs(from)
      .tz(DEVICE_TZ)
      .subtract(1, "day")
      .format("YYYY-MM-DD");
    const isStartOfWibDay =
      dayjs(from).tz(DEVICE_TZ).format("HH:mm:ss") === "00:00:00";

    if (isStartOfWibDay) {
      const tailRes = await apiPool
        .query(
          `SELECT last_dtu AS dtu, last_ignition AS ignition
           FROM device_downtime_daily_tail
           WHERE summary_date = $1::date
             AND device_id = $2
           LIMIT 1`,
          [prevDateStr, req.params.id],
        )
        .catch(() => ({ rows: [] }));
      if (tailRes.rows.length > 0 && tailRes.rows[0].dtu) {
        prevPoint = tailRes.rows[0];
      }
    }

    if (!prevPoint) {
      const fallbackRes = await apiPool.query(
        `SELECT dtu, ignition
         FROM device_delay_history
         WHERE device_id = $1
           AND dtu < $2
           AND dtu >= $2::timestamptz - interval '7 days'
           AND received_at >= $2::timestamptz - interval '8 days'
           AND received_at <  $2::timestamptz + interval '1 day'
         ORDER BY dtu DESC, received_at DESC
         LIMIT 1`,
        [req.params.id, from],
      );
      if (fallbackRes.rows.length > 0) {
        prevPoint = fallbackRes.rows[0];
      }
    }

    res.json({ rows, prevPoint });
  }),
);

router.get(
  "/api/fleet/trend",
  asyncHandler(async (req, res) => {
    const range = req.query.range === "7d" ? "7d" : "24h";
    const rows = await getFleetTrend(range);
    res.json({ range, points: rows });
  }),
);

router.get("/api/traffic/live", (req, res) => {
  res.json(trafficCumulative);
});

router.get(
  "/api/traffic/last-idle",
  asyncHandler(async (req, res) => {
    const { rows } = await apiPool.query(`
      WITH prev_min AS (
        SELECT date_trunc('minute', NOW()) - interval '1 minute' AS m
      ),
      buckets AS (
        SELECT DISTINCT bucket_start AS b
        FROM action_traffic_history
        WHERE bucket_start <= (SELECT m FROM prev_min)
      ),
      gaps AS (
        SELECT b, LEAD(b) OVER (ORDER BY b) AS next_b
        FROM buckets
      ),
      idle_candidates AS (
        SELECT next_b - interval '1 minute' AS idle_at
        FROM gaps
        WHERE next_b IS NOT NULL AND next_b - b > interval '1 minute'
        UNION ALL
        SELECT (SELECT m FROM prev_min) AS idle_at
        WHERE NOT EXISTS (SELECT 1 FROM buckets)
           OR (SELECT MAX(b) FROM buckets) < (SELECT m FROM prev_min)
      )
      SELECT MAX(idle_at) AS last_idle_at FROM idle_candidates
    `);
    res.json({ lastIdleAt: rows[0]?.last_idle_at || null });
  }),
);

router.get(
  "/api/traffic/history",
  asyncHandler(async (req, res) => {
    const { from, to } = getTimeWindow(req);
    const { rows } = await apiPool.query(
      `SELECT action, bucket_start AS bucket, count
       FROM action_traffic_history
       WHERE bucket_start >= date_trunc('minute', $1::timestamptz)
         AND bucket_start <= date_trunc('minute', $2::timestamptz)
       ORDER BY bucket_start ASC`,
      [from, to],
    );
    res.json(rows);
  }),
);

router.get(
  "/api/daily-downtime",
  asyncHandler(async (req, res) => {
    const defaultDate = dayjs()
      .tz(DEVICE_TZ)
      .subtract(1, "day")
      .format("YYYY-MM-DD");
    const date = String(req.query.date || defaultDate);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res
        .status(400)
        .json({ error: "Invalid date format; expected YYYY-MM-DD." });
    }

    const data = await getOrGenerateDailyDowntime(date, {
      cancelOnCloseRes: res,
    });
    res.json(data);
  }),
);

router.get(
  "/api/monthly-downtime",
  asyncHandler(async (req, res) => {
    const defaultMonth = dayjs().tz(DEVICE_TZ).format("YYYY-MM");
    const month = String(req.query.month || defaultMonth);
    if (!/^\d{4}-\d{2}$/.test(month)) {
      return res
        .status(400)
        .json({ error: "Invalid month format; expected YYYY-MM." });
    }

    const data = await getMonthlyDowntime(month);
    res.json(data);
  }),
);

router.get(
  "/api/summary/email-preview",
  asyncHandler(async (req, res) => {
    const date = req.query.date ? String(req.query.date) : undefined;
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res
        .status(400)
        .json({ error: "Invalid date format; expected YYYY-MM-DD." });
    }
    const isTest = req.query.test !== "0";
    const html = await renderDailyEmailPreview(date, { isTest });
    res.type("html").send(html);
  }),
);

router.post(
  "/api/summary/send-email",
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const date = body.date ? String(body.date) : undefined;
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res
        .status(400)
        .json({ error: "Invalid date format; expected YYYY-MM-DD." });
    }
    const isTest = body.test !== false;
    const to = body.to ? String(body.to) : undefined;
    const force = body.force === true;
    const result = await sendDailySummaryEmail(date, { to, isTest, force });
    res.json(result);
  }),
);

module.exports = router;
