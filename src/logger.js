const dayjs = require("dayjs");
const utc = require("dayjs/plugin/utc");
const timezone = require("dayjs/plugin/timezone");

dayjs.extend(utc);
dayjs.extend(timezone);

const LOG_TZ = "Asia/Jakarta";
const LOG_FORMAT = (process.env.LOG_FORMAT || "text").toLowerCase();
const LEVEL_WEIGHT = { debug: 10, info: 20, warn: 30, error: 40 };
const ACTIVE_LEVEL =
  LEVEL_WEIGHT[(process.env.LOG_LEVEL || "info").toLowerCase()] ||
  LEVEL_WEIGHT.info;

function formatArg(arg) {
  if (arg instanceof Error) return arg.stack || arg.message;
  if (typeof arg === "object" && arg !== null) {
    try {
      return JSON.stringify(arg);
    } catch (_) {
      return String(arg);
    }
  }
  return String(arg);
}

function emit(level, tag, args) {
  if (LEVEL_WEIGHT[level] < ACTIVE_LEVEL) return;
  const ts = dayjs().tz(LOG_TZ).format("YYYY-MM-DD HH:mm:ss.SSS");
  const msg = args.map(formatArg).join(" ");
  const out =
    level === "error"
      ? console.error
      : level === "warn"
        ? console.warn
        : console.log;

  if (LOG_FORMAT === "json") {
    out(JSON.stringify({ ts, level, tag, msg }));
    return;
  }
  const lvl = level.toUpperCase().padEnd(5);
  out(`${ts} [${lvl}] [${tag}] ${msg}`);
}

function createLogger(tag) {
  return {
    debug: (...args) => emit("debug", tag, args),
    info: (...args) => emit("info", tag, args),
    warn: (...args) => emit("warn", tag, args),
    error: (...args) => emit("error", tag, args),
  };
}

// Rate-limit repetitive error logs while reporting how many occurred during the quiet window.
function createThrottledLogger(logFn, intervalMs = 15000) {
  let lastLoggedAt = 0;
  let suppressed = 0;
  return (...args) => {
    const now = Date.now();
    if (now - lastLoggedAt < intervalMs) {
      suppressed++;
      return;
    }
    const extra = suppressed > 0 ? ` (+${suppressed} suppressed)` : "";
    suppressed = 0;
    lastLoggedAt = now;
    logFn(...args, ...(extra ? [extra] : []));
  };
}

module.exports = { createLogger, createThrottledLogger };
