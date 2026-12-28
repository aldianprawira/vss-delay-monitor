const express = require("express");
const {
  PORT,
  DEVICE_TZ,
  HISTORY_RETENTION_DAYS,
  ROLLUP_MINUTE_RETENTION_DAYS,
  PROXY_URL,
  EMAIL_ENABLED,
  EMAIL_TEST_MODE,
} = require("./src/config");
const { createLogger } = require("./src/logger");
const { startStatsLogger } = require("./src/state");
const { startIngestor } = require("./src/ingestor");
const { startWriterLoops } = require("./src/writer");
const { startPartitionMaintenance } = require("./src/maintenance");
const { startDailyDowntimeScheduler } = require("./src/dailyDowntime");
const { startFleetTrendCollector } = require("./src/fleetTrend");
const { startDailyEmailScheduler } = require("./src/dailyEmail");
const routes = require("./src/routes");

const log = createLogger("server");

process.on("unhandledRejection", (reason) => {
  log.error(
    "unhandledRejection:",
    reason instanceof Error ? reason.stack : reason,
  );
});

// Exit on uncaught exceptions so the process supervisor (PM2/Docker/K8s) can restart cleanly.
process.on("uncaughtException", (err) => {
  log.error("uncaughtException:", err.stack || err);
  process.exit(1);
});

const app = express();
app.use(express.json());
app.use(express.static("public"));
app.use(routes);

app.use((err, req, res, next) => {
  if (err.code === "57014" && (req.destroyed || res.writableEnded)) return;
  log.error(`${req.method} ${req.originalUrl}:`, err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "internal_error" });
});

app.listen(PORT, () => {
  log.info(`Dashboard running at http://localhost:${PORT}`);
  log.info(
    `Config: tz=${DEVICE_TZ} retention=${HISTORY_RETENTION_DAYS}d ingestLogRetention=${ROLLUP_MINUTE_RETENTION_DAYS}d proxy=${PROXY_URL ? "on" : "off"} email=${EMAIL_ENABLED ? `on(test=${EMAIL_TEST_MODE})` : "off"} logLevel=${process.env.LOG_LEVEL || "info"}`,
  );
});

startStatsLogger();
startIngestor();

// Ensure daily partitions exist before starting database write loops so initial batches do not spill into the default partition.
startPartitionMaintenance().finally(() => {
  startWriterLoops();
  startDailyDowntimeScheduler();
  startFleetTrendCollector();
  startDailyEmailScheduler();
});
