const dayjs = require("dayjs");
const utc = require("dayjs/plugin/utc");
const timezone = require("dayjs/plugin/timezone");

dayjs.extend(utc);
dayjs.extend(timezone);

const {
  DEVICE_TZ,
  HISTORY_RETENTION_DAYS,
  SUMMARY_TIMEOUT_MS,
  EXCLUDED_DEVICE_LIKE_PATTERNS,
} = require("./config");
const { apiPool, writerPool, withTransaction } = require("./db");
const { createLogger } = require("./logger");

const log = createLogger("daily-dt");

const TJ_INTERVAL_SEC = 5;
const BACKFILL_MAX_DAYS = 7;
const downtimeCache = new Map();
const inFlightByDate = new Map();
const emptyFinalizedDates = new Set();
let tablesReady = false;

async function ensureDailyDowntimeTable() {
  if (tablesReady) return;
  await writerPool.query(`
    CREATE TABLE IF NOT EXISTS daily_downtime_snapshots (
      summary_date DATE PRIMARY KEY,
      captured_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      data JSONB NOT NULL
    )
  `);
  await writerPool.query(`
    CREATE TABLE IF NOT EXISTS device_downtime_daily_tail (
      summary_date  DATE NOT NULL,
      device_id     TEXT NOT NULL,
      last_dtu      TIMESTAMPTZ NOT NULL,
      last_ignition SMALLINT,
      PRIMARY KEY (summary_date, device_id)
    )
  `);
  tablesReady = true;
}

async function getPreviousTailPoints(dateStr, from, client) {
  const prevMap = new Map();

  // 1. Load the latest saved end-of-day point strictly before dateStr (survives 7-day raw retention).
  const tailRes = await client.query(
    `SELECT DISTINCT ON (device_id)
       device_id,
       last_dtu,
       last_ignition,
       summary_date::text AS date_str
     FROM device_downtime_daily_tail
     WHERE summary_date < $1
     ORDER BY device_id, summary_date DESC`,
    [dateStr],
  );
  let latestTailStr = null;
  for (const r of tailRes.rows) {
    prevMap.set(String(r.device_id), {
      lastDtu: new Date(r.last_dtu),
      lastIgnition: r.last_ignition === null ? null : Number(r.last_ignition),
    });
    if (!latestTailStr || r.date_str > latestTailStr) {
      latestTailStr = r.date_str;
    }
  }

  // 2. Skip scanning raw history if yesterday's tail is already stored.
  const yesterdayStr = dayjs.tz(`${dateStr} 00:00:00`, DEVICE_TZ).subtract(1, "day").format("YYYY-MM-DD");
  if (latestTailStr === yesterdayStr) {
    return prevMap;
  }

  // Otherwise only scan the narrow window since the last stored tail (or 1 day max when bootstrapping).
  const rawLookbackStart = latestTailStr
    ? dayjs.tz(`${latestTailStr} 00:00:00`, DEVICE_TZ).add(1, "day").toDate()
    : dayjs(from).subtract(1, "day").toDate();

  const rawRes = await client.query(
    `SELECT DISTINCT ON (device_id)
       device_id,
       dtu AS last_dtu,
       ignition AS last_ignition
     FROM device_delay_history
     WHERE dtu < $1
       AND received_at >= $2
       AND received_at <  $1::timestamptz + interval '1 day'
     ORDER BY device_id, dtu DESC, received_at DESC`,
    [from, rawLookbackStart],
  );
  for (const r of rawRes.rows) {
    const id = String(r.device_id);
    const dtu = new Date(r.last_dtu);
    const existing = prevMap.get(id);
    if (!existing || dtu >= existing.lastDtu) {
      prevMap.set(id, {
        lastDtu: dtu,
        lastIgnition: r.last_ignition === null ? null : Number(r.last_ignition),
      });
    }
  }

  return prevMap;
}

async function computeIngestOutages(from, to) {
  try {
    const firstRow = await apiPool.query(
      "SELECT MIN(bucket_start) AS first_at FROM ingest_status_minute",
    );
    const firstAt = firstRow.rows[0]?.first_at;
    if (!firstAt) {
      return {
        trackingStarted: false,
        serverDownMin: 0,
        wsDownMin: 0,
        vssSilentMin: 0,
        totalAffectedMin: 0,
      };
    }

    const effectiveStart = new Date(
      Math.max(from.getTime(), new Date(firstAt).getTime()),
    );
    // Exclude the still-in-progress current minute so live requests never report false server downtime.
    const currentMinMs = Math.floor(Date.now() / 60000) * 60000;
    const effectiveEnd = new Date(Math.min(to.getTime(), currentMinMs));

    if (effectiveStart >= effectiveEnd) {
      return {
        trackingStarted: true,
        serverDownMin: 0,
        wsDownMin: 0,
        vssSilentMin: 0,
        totalAffectedMin: 0,
      };
    }

    const { rows } = await apiPool.query(
      `WITH mins AS (
         SELECT generate_series($1::timestamptz, $2::timestamptz - interval '1 minute', interval '1 minute') AS b
       )
       SELECT
         COUNT(*) FILTER (WHERE s.bucket_start IS NULL)::integer AS server_down_min,
         COUNT(*) FILTER (WHERE s.bucket_start IS NOT NULL AND s.ws_state <> 'connected' AND s.data_count = 0)::integer AS ws_down_min,
         COUNT(*) FILTER (WHERE s.bucket_start IS NOT NULL AND s.ws_state = 'connected' AND s.data_count = 0)::integer AS vss_silent_min
       FROM mins m
       LEFT JOIN ingest_status_minute s ON s.bucket_start = m.b`,
      [effectiveStart, effectiveEnd],
    );

    const r = rows[0] || {};
    const serverDownMin = Number(r.server_down_min) || 0;
    const wsDownMin = Number(r.ws_down_min) || 0;
    const vssSilentMin = Number(r.vss_silent_min) || 0;
    return {
      trackingStarted: true,
      serverDownMin,
      wsDownMin,
      vssSilentMin,
      totalAffectedMin: serverDownMin + wsDownMin + vssSilentMin,
    };
  } catch (err) {
    // Table may not exist yet before the updated writer runs its first flush.
    if (err.code === "42P01") {
      return {
        trackingStarted: false,
        serverDownMin: 0,
        wsDownMin: 0,
        vssSilentMin: 0,
        totalAffectedMin: 0,
      };
    }
    throw err;
  }
}

function getDayBounds(dateStr) {
  const start = dayjs.tz(`${dateStr} 00:00:00`, DEVICE_TZ);
  if (!start.isValid() || start.format("YYYY-MM-DD") !== dateStr) {
    const err = new Error("Invalid date format; expected YYYY-MM-DD.");
    err.status = 400;
    throw err;
  }
  const end = start.add(1, "day");
  return { from: start.toDate(), to: end.toDate() };
}

async function computeDailyDowntime(
  dateStr,
  { cancelOnCloseRes, statementTimeoutMs = SUMMARY_TIMEOUT_MS } = {},
) {
  const { from, to } = getDayBounds(dateStr);
  const tStart = Date.now();

  const { rows, tailRows, incidentRows, registeredRows } = await withTransaction(
    apiPool,
    async (client) => {
      const tTail = Date.now();
      const prevMap = await getPreviousTailPoints(dateStr, from, client);
      log.debug(
        `[${dateStr}] prevTail loaded: ${prevMap.size} devices in ${Date.now() - tTail}ms`,
      );
      const prevIds = [];
      const prevDtus = [];
      const prevIgns = [];
      for (const [deviceId, pt] of prevMap.entries()) {
        prevIds.push(deviceId);
        prevDtus.push(pt.lastDtu);
        prevIgns.push(pt.lastIgnition);
      }

      // Single scan of the target day including has_location = 0 rows so OFF events in low-GPS areas
      // still advance off_epoch and break the ON session (preventing false parking downtime).
      await client.query(
        `CREATE TEMP TABLE tmp_dd_all ON COMMIT DROP AS
         SELECT
           device_id,
           device_name,
           dtu,
           ignition,
           has_location,
           ROW_NUMBER() OVER (PARTITION BY device_id ORDER BY dtu ASC, received_at ASC) AS rn_all,
           SUM(CASE WHEN ignition IS DISTINCT FROM 1 THEN 1 ELSE 0 END)
             OVER (PARTITION BY device_id ORDER BY dtu ASC, received_at ASC) AS off_epoch
         FROM device_delay_history
         WHERE dtu >= $1
           AND dtu <  $2
           -- Keep received_at bounded around the target day so PostgreSQL prunes irrelevant partitions.
           AND received_at >= $1::timestamptz - interval '1 hour'
           AND received_at <  $2::timestamptz + interval '1 day'
           AND (
             cardinality($3::text[]) = 0
             OR NOT (COALESCE(device_name, '') ILIKE ANY($3::text[]))
           )`,
        [from, to, EXCLUDED_DEVICE_LIKE_PATTERNS],
      );

      await client.query(
        `CREATE TEMP TABLE tmp_dd_stitched ON COMMIT DROP AS
         WITH prev_tail AS (
           SELECT device_id, last_dtu, last_ignition
           FROM unnest($1::text[], $2::timestamptz[], $3::smallint[])
             AS t(device_id, last_dtu, last_ignition)
         ),
         valid_on_lag AS (
           SELECT
             device_id,
             device_name,
             dtu,
             ignition,
             off_epoch,
             ROW_NUMBER() OVER (PARTITION BY device_id ORDER BY rn_all ASC) AS rn_valid_on,
             LAG(dtu) OVER (PARTITION BY device_id, off_epoch ORDER BY rn_all ASC) AS prev_dtu
           FROM tmp_dd_all
           WHERE has_location = 1 AND ignition = 1
         )
         SELECT
           v.device_id,
           v.device_name,
           v.dtu,
           v.ignition,
           v.off_epoch,
           CASE
             WHEN v.rn_valid_on = 1 AND v.off_epoch = 0 THEN pt.last_dtu
             ELSE v.prev_dtu
           END AS eff_prev_dtu,
           CASE
             WHEN v.rn_valid_on = 1 AND v.off_epoch = 0 THEN pt.last_ignition
             WHEN v.prev_dtu IS NOT NULL THEN 1::smallint
             ELSE NULL::smallint
           END AS eff_prev_ignition
         FROM valid_on_lag v
         LEFT JOIN prev_tail pt
           ON pt.device_id = v.device_id
          AND v.rn_valid_on = 1
          AND v.off_epoch = 0
         UNION ALL
         SELECT
           a.device_id,
           a.device_name,
           a.dtu,
           a.ignition,
           a.off_epoch,
           NULL::timestamptz AS eff_prev_dtu,
           NULL::smallint AS eff_prev_ignition
         FROM tmp_dd_all a
         WHERE a.has_location = 1
           AND a.ignition IS DISTINCT FROM 1`,
        [prevIds, prevDtus, prevIgns],
      );

      const result = await client.query(
        `SELECT
           device_id,
           MAX(device_name) AS device_name,
           COALESCE(
             SUM(
               CASE
                 WHEN eff_prev_ignition = 1 AND ignition = 1 AND eff_prev_dtu IS NOT NULL
                   -- Clamp cross-day gaps to the start of the target day so daily downtime never exceeds 24h.
                   THEN LEAST(
                     GREATEST(EXTRACT(EPOCH FROM (dtu - GREATEST(eff_prev_dtu, $1))), 0),
                     GREATEST(EXTRACT(EPOCH FROM (dtu - eff_prev_dtu)) - $2, 0)
                   )
                 ELSE 0
               END
             ),
             0
           )::double precision AS downtime_sec,
           COALESCE(
             SUM(
               CASE
                 WHEN eff_prev_ignition = 1 AND ignition = 1 AND eff_prev_dtu IS NOT NULL
                      AND EXTRACT(EPOCH FROM (dtu - eff_prev_dtu)) > $2
                   THEN 1
                 ELSE 0
               END
             ),
             0
           )::integer AS incidents
         FROM tmp_dd_stitched
         GROUP BY device_id
         ORDER BY downtime_sec DESC, incidents DESC, device_id ASC`,
        [from, TJ_INTERVAL_SEC],
      );

      const endTailRes = await client.query(
        `SELECT DISTINCT ON (device_id)
           device_id,
           dtu AS last_dtu,
           ignition AS last_ignition
         FROM tmp_dd_all
         ORDER BY device_id, dtu DESC, rn_all DESC`,
      );

      const incidentRes = await client.query(
        `SELECT
           device_id,
           GREATEST(eff_prev_dtu, $1) AS start_dtu,
           dtu AS end_dtu,
           LEAST(
             GREATEST(EXTRACT(EPOCH FROM (dtu - GREATEST(eff_prev_dtu, $1))), 0),
             GREATEST(EXTRACT(EPOCH FROM (dtu - eff_prev_dtu)) - $2, 0)
           )::double precision AS downtime_sec
         FROM tmp_dd_stitched
         WHERE eff_prev_ignition = 1
           AND ignition = 1
           AND eff_prev_dtu IS NOT NULL
           AND EXTRACT(EPOCH FROM (dtu - eff_prev_dtu)) > $2`,
        [from, TJ_INTERVAL_SEC],
      );

      const registeredRes = await client.query(
        `SELECT DISTINCT ON (COALESCE(device_name, device_id))
           device_id,
           device_name,
           last_dtu,
           last_received,
           ignition,
           has_location
         FROM device_latest_state
         WHERE cardinality($1::text[]) = 0
            OR NOT (COALESCE(device_name, '') ILIKE ANY($1::text[]))
         ORDER BY COALESCE(device_name, device_id),
                  last_received DESC,
                  last_dtu DESC`,
        [EXCLUDED_DEVICE_LIKE_PATTERNS],
      );

      return {
        rows: result.rows,
        tailRows: endTailRes.rows,
        incidentRows: incidentRes.rows,
        registeredRows: registeredRes.rows,
      };
    },
    { statementTimeoutMs, cancelOnCloseRes },
  );

  log.debug(`[${dateStr}] SQL queries completed in ${Date.now() - tStart}ms`);

  const devices = rows.map((r) => ({
    deviceId: String(r.device_id),
    deviceName: r.device_name || null,
    downtimeSec: Math.round(Number(r.downtime_sec) || 0),
    incidents: Number(r.incidents) || 0,
  }));

  const seenDeviceIds = new Set(devices.map((d) => d.deviceId));
  const seenDeviceNames = new Set(
    devices.filter((d) => d.deviceName).map((d) => d.deviceName),
  );
  const noDataDevices = (registeredRows || [])
    .filter(
      (r) =>
        !seenDeviceIds.has(String(r.device_id)) &&
        (!r.device_name || !seenDeviceNames.has(r.device_name)),
    )
    .map((r) => ({
      deviceId: String(r.device_id),
      deviceName: r.device_name || null,
      lastDtu: r.last_dtu ? new Date(r.last_dtu).toISOString() : null,
      lastReceived: r.last_received
        ? new Date(r.last_received).toISOString()
        : null,
      lastIgnition: r.ignition === null ? null : Number(r.ignition),
      lastLocation: r.has_location === null ? null : Number(r.has_location),
    }))
    .sort((a, b) => {
      const ta = a.lastReceived ? new Date(a.lastReceived).getTime() : 0;
      const tb = b.lastReceived ? new Date(b.lastReceived).getTime() : 0;
      return ta - tb;
    });

  const totalDowntimeSec = devices.reduce((sum, d) => sum + d.downtimeSec, 0);
  const totalIncidents = devices.reduce((sum, d) => sum + d.incidents, 0);
  const devicesWithDowntime = devices.filter((d) => d.downtimeSec > 0).length;
  // Distribute each incident proportionally across overlapped hours (WIB) so multi-hour gaps don't spike only in the end hour.
  const hourlyBuckets = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    downtimeSec: 0,
    incidents: 0,
  }));
  const hourlyDeviceMaps = Array.from({ length: 24 }, () => new Map());
  const addHourlyDevice = (hour, devId, dtSec, incCount) => {
    const m = hourlyDeviceMaps[hour];
    const cur = m.get(devId);
    if (cur) {
      cur.downtimeSec += dtSec;
      cur.incidents += incCount;
    } else {
      m.set(devId, { downtimeSec: dtSec, incidents: incCount });
    }
  };
  const dayStartMs = from.getTime();
  const HOUR_MS = 3600 * 1000;

  for (const inc of incidentRows || []) {
    const devId = String(inc.device_id);
    const startMs = new Date(inc.start_dtu).getTime();
    const endMs = new Date(inc.end_dtu).getTime();
    const dtSec = Math.max(0, Number(inc.downtime_sec) || 0);

    const endHour = Math.min(23, Math.max(0, Math.floor((endMs - dayStartMs) / HOUR_MS)));
    hourlyBuckets[endHour].incidents += 1;
    addHourlyDevice(endHour, devId, 0, 1);

    if (dtSec <= 0) continue;
    const spanMs = endMs - startMs;
    if (spanMs <= 0) {
      hourlyBuckets[endHour].downtimeSec += dtSec;
      addHourlyDevice(endHour, devId, dtSec, 0);
      continue;
    }

    const firstHour = Math.min(23, Math.max(0, Math.floor((startMs - dayStartMs) / HOUR_MS)));
    for (let h = firstHour; h <= endHour; h++) {
      const hStart = dayStartMs + h * HOUR_MS;
      const hEnd = hStart + HOUR_MS;
      const overlap = Math.min(endMs, hEnd) - Math.max(startMs, hStart);
      if (overlap > 0) {
        const share = dtSec * (overlap / spanMs);
        hourlyBuckets[h].downtimeSec += share;
        addHourlyDevice(h, devId, share, 0);
      }
    }
  }

  const hourly = hourlyBuckets.map((b, h) => ({
    hour: b.hour,
    downtimeSec: Math.round(b.downtimeSec),
    incidents: b.incidents,
    devices: [...hourlyDeviceMaps[h].entries()]
      .map(([deviceId, st]) => [
        deviceId,
        Math.round(st.downtimeSec),
        st.incidents,
      ])
      .filter((entry) => entry[1] > 0 || entry[2] > 0)
      .sort((a, b) => b[1] - a[1] || b[2] - a[2] || a[0].localeCompare(b[0])),
  }));

  const outages = await computeIngestOutages(from, to);

  return {
    data: {
      date: dateStr,
      intervalSec: TJ_INTERVAL_SEC,
      capturedAt: new Date().toISOString(),
      outages,
      hourly,
      totals: {
        devices: devices.length,
        devicesWithDowntime,
        totalIncidents,
        totalDowntimeSec,
        noDataDevices: noDataDevices.length,
      },
      devices,
      noDataDevices,
    },
    tailRows,
  };
}

async function getOrGenerateDailyDowntime(dateStr, options = {}) {
  const todayStr = dayjs().tz(DEVICE_TZ).format("YYYY-MM-DD");
  const isFinalizedDay = dateStr < todayStr;

  if (isFinalizedDay && downtimeCache.has(dateStr)) {
    return downtimeCache.get(dateStr);
  }

  await ensureDailyDowntimeTable();

  if (isFinalizedDay) {
    const existing = await apiPool.query(
      "SELECT data FROM daily_downtime_snapshots WHERE summary_date = $1",
      [dateStr],
    );
    if (existing.rows.length > 0) {
      const snap = existing.rows[0].data;
      downtimeCache.set(dateStr, snap);
      return snap;
    }
  }

  const oldestAllowed = dayjs()
    .tz(DEVICE_TZ)
    .subtract(HISTORY_RETENTION_DAYS, "day")
    .format("YYYY-MM-DD");

  if (dateStr > todayStr) {
    return {
      date: dateStr,
      intervalSec: TJ_INTERVAL_SEC,
      capturedAt: null,
      empty: true,
      message: "Future date has no telemetry data yet.",
      totals: {
        devices: 0,
        devicesWithDowntime: 0,
        totalIncidents: 0,
        totalDowntimeSec: 0,
      },
      devices: [],
    };
  }

  if (dateStr < oldestAllowed) {
    return {
      date: dateStr,
      intervalSec: TJ_INTERVAL_SEC,
      capturedAt: null,
      empty: true,
      message: `No saved snapshot found and raw history retention (${HISTORY_RETENTION_DAYS} days) has expired for this date.`,
      totals: {
        devices: 0,
        devicesWithDowntime: 0,
        totalIncidents: 0,
        totalDowntimeSec: 0,
      },
      devices: [],
    };
  }

  if (inFlightByDate.has(dateStr)) {
    return inFlightByDate.get(dateStr);
  }

  // Never cancel shared in-flight snapshot queries when one HTTP client disconnects.
  const computeOpts = isFinalizedDay
    ? { statementTimeoutMs: options.statementTimeoutMs }
    : options;

  const work = (async () => {
    const { data, tailRows } = await computeDailyDowntime(dateStr, computeOpts);

    if (isFinalizedDay && data.devices.length > 0) {
      await withTransaction(writerPool, async (client) => {
        await client.query(
          `INSERT INTO daily_downtime_snapshots (summary_date, captured_at, data)
           VALUES ($1, now(), $2)
           ON CONFLICT (summary_date) DO NOTHING`,
          [dateStr, JSON.stringify(data)],
        );
        if (tailRows.length > 0) {
          const ids = tailRows.map((r) => String(r.device_id));
          const dtus = tailRows.map((r) => new Date(r.last_dtu));
          const igns = tailRows.map((r) =>
            r.last_ignition === null ? null : Number(r.last_ignition),
          );
          await client.query(
            `INSERT INTO device_downtime_daily_tail (summary_date, device_id, last_dtu, last_ignition)
             SELECT $1::date, t.device_id, t.last_dtu, t.last_ignition
             FROM unnest($2::text[], $3::timestamptz[], $4::smallint[])
               AS t(device_id, last_dtu, last_ignition)
             ON CONFLICT (summary_date, device_id) DO UPDATE SET
               last_dtu      = EXCLUDED.last_dtu,
               last_ignition = EXCLUDED.last_ignition
             WHERE EXCLUDED.last_dtu >= device_downtime_daily_tail.last_dtu`,
            [dateStr, ids, dtus, igns],
          );
        }
      });
      downtimeCache.set(dateStr, data);
    }

    return data;
  })().finally(() => {
    inFlightByDate.delete(dateStr);
  });

  inFlightByDate.set(dateStr, work);
  return work;
}

async function getMonthlyDowntime(monthStr) {
  const start = dayjs.tz(`${monthStr}-01 00:00:00`, DEVICE_TZ);
  if (!start.isValid() || start.format("YYYY-MM") !== monthStr) {
    const err = new Error("Invalid month format; expected YYYY-MM.");
    err.status = 400;
    throw err;
  }

  await ensureDailyDowntimeTable();

  const daysInMonth = start.daysInMonth();
  const startDateStr = start.format("YYYY-MM-DD");
  const endDateStr = start.endOf("month").format("YYYY-MM-DD");
  const todayStr = dayjs().tz(DEVICE_TZ).format("YYYY-MM-DD");

  const { rows } = await apiPool.query(
    `SELECT summary_date::text AS date_str, data
     FROM daily_downtime_snapshots
     WHERE summary_date >= $1::date
       AND summary_date <= $2::date
     ORDER BY summary_date ASC`,
    [startDateStr, endDateStr],
  );

  const byDate = new Map();
  for (const r of rows) {
    byDate.set(r.date_str, r.data);
  }

  const daily = [];
  const deviceMap = new Map();
  let totalDowntimeSec = 0;
  let totalIncidents = 0;
  let serverDownMin = 0;
  let wsDownMin = 0;
  let vssSilentMin = 0;
  let capturedDays = 0;

  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${monthStr}-${String(day).padStart(2, "0")}`;
    const snap = byDate.get(dateStr) || null;
    if (!snap) {
      daily.push({
        date: dateStr,
        day,
        captured: false,
        downtimeSec: 0,
        incidents: 0,
        devices: 0,
        serverDownMin: 0,
        wsDownMin: 0,
        vssSilentMin: 0,
      });
      continue;
    }

    capturedDays++;
    const dayDt = Number(snap.totals?.totalDowntimeSec) || 0;
    const dayInc = Number(snap.totals?.totalIncidents) || 0;
    const dayDevs = Number(snap.totals?.devices) || 0;
    const o = snap.outages || {};
    const dServer = Number(o.serverDownMin) || 0;
    const dWs = Number(o.wsDownMin) || 0;
    const dVss = Number(o.vssSilentMin) || 0;

    totalDowntimeSec += dayDt;
    totalIncidents += dayInc;
    serverDownMin += dServer;
    wsDownMin += dWs;
    vssSilentMin += dVss;

    const dayNoData = (snap.noDataDevices || []).length;

    daily.push({
      date: dateStr,
      day,
      captured: true,
      downtimeSec: Math.round(dayDt),
      incidents: dayInc,
      devices: dayDevs,
      noDataDevices: dayNoData,
      serverDownMin: dServer,
      wsDownMin: dWs,
      vssSilentMin: dVss,
    });

    for (const dev of snap.devices || []) {
      const id = String(dev.deviceId);
      const dt = Math.round(Number(dev.downtimeSec) || 0);
      const inc = Number(dev.incidents) || 0;
      const cur = deviceMap.get(id);
      if (!cur) {
        deviceMap.set(id, {
          deviceId: id,
          deviceName: dev.deviceName || null,
          activeDays: 1,
          noDataDays: 0,
          downtimeDays: dt > 0 ? 1 : 0,
          incidents: inc,
          totalDowntimeSec: dt,
          worstDaySec: dt,
          worstDayDate: dt > 0 ? dateStr : null,
          lastIgnition: null,
          lastLocation: null,
          lastDtu: null,
          lastReceived: null,
        });
      } else {
        if (dev.deviceName) cur.deviceName = dev.deviceName;
        cur.activeDays++;
        if (dt > 0) cur.downtimeDays++;
        cur.incidents += inc;
        cur.totalDowntimeSec += dt;
        if (dt > cur.worstDaySec) {
          cur.worstDaySec = dt;
          cur.worstDayDate = dateStr;
        }
      }
    }

    for (const nd of snap.noDataDevices || []) {
      const id = String(nd.deviceId);
      const cur = deviceMap.get(id);
      if (!cur) {
        deviceMap.set(id, {
          deviceId: id,
          deviceName: nd.deviceName || null,
          activeDays: 0,
          noDataDays: 1,
          downtimeDays: 0,
          incidents: 0,
          totalDowntimeSec: 0,
          worstDaySec: 0,
          worstDayDate: null,
          lastIgnition: nd.lastIgnition ?? null,
          lastLocation: nd.lastLocation ?? null,
          lastDtu: nd.lastDtu || null,
          lastReceived: nd.lastReceived || null,
        });
      } else {
        if (nd.deviceName) cur.deviceName = nd.deviceName;
        cur.noDataDays++;
        if (nd.lastReceived) {
          if (!cur.lastReceived || nd.lastReceived > cur.lastReceived) {
            cur.lastReceived = nd.lastReceived;
            cur.lastDtu = nd.lastDtu || cur.lastDtu;
            cur.lastIgnition = nd.lastIgnition ?? cur.lastIgnition;
            cur.lastLocation = nd.lastLocation ?? cur.lastLocation;
          }
        }
      }
    }
  }

  const allEntries = [...deviceMap.values()];
  const devices = allEntries
    .filter((d) => d.activeDays > 0)
    .sort(
      (a, b) =>
        b.totalDowntimeSec - a.totalDowntimeSec ||
        b.incidents - a.incidents ||
        a.deviceId.localeCompare(b.deviceId),
    );
  const noDataDevices = allEntries
    .filter((d) => d.activeDays === 0 && d.noDataDays > 0)
    .sort((a, b) => {
      const ta = a.lastReceived ? new Date(a.lastReceived).getTime() : 0;
      const tb = b.lastReceived ? new Date(b.lastReceived).getTime() : 0;
      return ta - tb;
    });
  const devicesWithDowntime = devices.filter(
    (d) => d.totalDowntimeSec > 0,
  ).length;
  const elapsedDays =
    monthStr < todayStr.slice(0, 7)
      ? daysInMonth
      : monthStr === todayStr.slice(0, 7)
        ? Math.max(0, Number(todayStr.slice(8, 10)) - 1)
        : 0;

  return {
    month: monthStr,
    daysInMonth,
    elapsedDays,
    capturedDays,
    totals: {
      devices: devices.length,
      devicesWithDowntime,
      noDataDevices: noDataDevices.length,
      totalIncidents,
      totalDowntimeSec: Math.round(totalDowntimeSec),
      outages: {
        serverDownMin,
        wsDownMin,
        vssSilentMin,
        totalAffectedMin: serverDownMin + wsDownMin + vssSilentMin,
      },
    },
    daily,
    devices,
    noDataDevices,
  };
}

function msUntilNextMidnightBuffer() {
  const now = dayjs().tz(DEVICE_TZ);
  // Run 2 minutes after midnight so in-flight flushes for the closing day have landed.
  const next = now.add(1, "day").startOf("day").add(2, "minute");
  return Math.max(60 * 1000, next.valueOf() - now.valueOf());
}

async function runScheduledDowntimeSnapshot() {
  let currentDate = null;
  try {
    const nowWib = dayjs().tz(DEVICE_TZ);
    const lookbackDays = Math.min(
      BACKFILL_MAX_DAYS,
      Math.max(1, HISTORY_RETENTION_DAYS - 1),
    );
    let oldest = nowWib.subtract(lookbackDays, "day").startOf("day");
    const yesterday = nowWib.subtract(1, "day").startOf("day");

    // Never backfill earlier than the first saved snapshot (avoids re-scanning pre-migration days).
    const minRes = await apiPool.query(
      "SELECT MIN(summary_date)::text AS min_date FROM daily_downtime_snapshots",
    );
    const minSavedDate = minRes.rows[0]?.min_date || null;
    if (minSavedDate) {
      const minSavedDay = dayjs.tz(`${minSavedDate} 00:00:00`, DEVICE_TZ);
      if (minSavedDay.isAfter(oldest)) {
        oldest = minSavedDay;
      }
    }

    // Backfill missing finalized days chronologically so device_downtime_daily_tail stays stitched.
    for (let d = oldest; !d.isAfter(yesterday); d = d.add(1, "day")) {
      const dateStr = d.format("YYYY-MM-DD");
      currentDate = dateStr;
      if (emptyFinalizedDates.has(dateStr)) continue;
      const existing = await apiPool.query(
        "SELECT 1 FROM daily_downtime_snapshots WHERE summary_date = $1",
        [dateStr],
      );
      if (existing.rows.length > 0) continue;
      const t0 = Date.now();
      const snap = await getOrGenerateDailyDowntime(dateStr, {
        statementTimeoutMs: 180000,
      });
      const durationMs = Date.now() - t0;
      const tot = snap?.totals || {};
      if ((tot.devices || 0) === 0) {
        emptyFinalizedDates.add(dateStr);
      }
      log.info(
        `Snapshot ${dateStr} generated in ${durationMs}ms (devices=${tot.devices || 0}, noData=${tot.noDataDevices || 0}, incidents=${tot.totalIncidents || 0}, downtimeSec=${tot.totalDowntimeSec || 0}).`,
      );
    }
  } catch (err) {
    log.error(
      `Daily downtime snapshot failed${currentDate ? ` for ${currentDate}` : ""}:`,
      err.message,
    );
  }
}

function scheduleNextDowntimeSnapshot() {
  setTimeout(async () => {
    await runScheduledDowntimeSnapshot();
    scheduleNextDowntimeSnapshot();
  }, msUntilNextMidnightBuffer());
}

async function startDailyDowntimeScheduler() {
  try {
    await ensureDailyDowntimeTable();
    await runScheduledDowntimeSnapshot();
  } catch (err) {
    log.error("Failed to initialize daily downtime scheduler:", err.message);
  }
  scheduleNextDowntimeSnapshot();
}

module.exports = {
  getOrGenerateDailyDowntime,
  getMonthlyDowntime,
  startDailyDowntimeScheduler,
};
