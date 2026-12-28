const DELAY_CATEGORIES = [
  { key: "0-5s", min: 0, max: 5000, color: "#059669", tone: "ok" },
  { key: "5s-1m", min: 5000, max: 60000, color: "#d97706", tone: "warn" },
  { key: ">1m", min: 60000, max: Infinity, color: "#dc2626", tone: "err" },
];

const STALENESS_CATEGORIES = [
  { key: "< 1h", min: 0, max: 3600000, color: "#059669", tone: "ok" },
  { key: "1-6h", min: 3600000, max: 21600000, color: "#d97706", tone: "warn" },
  { key: "> 6h", min: 21600000, max: Infinity, color: "#dc2626", tone: "err" },
];

// Suppress negative signs when sub-second values round down to 0 to prevent rendering "-0s".
function splitSignedSeconds(ms) {
  const numericMs = Number(ms);
  if (!Number.isFinite(numericMs)) return null;
  const totalSeconds = Math.floor(Math.abs(numericMs) / 1000);
  return {
    sign: numericMs < 0 && totalSeconds > 0 ? "-" : "",
    totalSeconds,
  };
}

function formatDelay(ms) {
  const parsed = splitSignedSeconds(ms);
  if (!parsed) return "-";
  const { sign, totalSeconds } = parsed;

  if (totalSeconds < 60) return `${sign}${totalSeconds}s`;
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${sign}${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${sign}${hours}h ${minutes}m ${seconds}s`;
}

function formatStaleness(ms) {
  const parsed = splitSignedSeconds(ms);
  if (!parsed) return "-";
  const { sign, totalSeconds } = parsed;

  if (totalSeconds < 60) return `${sign}${totalSeconds}s ago`;
  if (totalSeconds < 3600) {
    return `${sign}${Math.floor(totalSeconds / 60)}m ago`;
  }
  if (totalSeconds < 86400) {
    return `${sign}${Math.floor(totalSeconds / 3600)}h ago`;
  }
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  return `${sign}${days}d ${hours}h ago`;
}

function getCategory(ms) {
  const absMs = Math.abs(Number(ms));
  return (
    DELAY_CATEGORIES.find((c) => absMs >= c.min && absMs < c.max) ||
    DELAY_CATEGORIES[DELAY_CATEGORIES.length - 1]
  );
}

function getStalenessCategory(ms) {
  const safeMs = Math.max(ms, 0);
  return (
    STALENESS_CATEGORIES.find((c) => safeMs >= c.min && safeMs < c.max) ||
    STALENESS_CATEGORIES[STALENESS_CATEGORIES.length - 1]
  );
}

// Pick human-friendly base-60 time steps so charts avoid awkward ticks like "16m 40s".
function computeNiceTimeAxis(maxSec, targetSteps = 4) {
  const safeMax = Math.max(Number(maxSec) || 0, 10);
  const NICE_STEPS = [
    10, 15, 30,
    60, 120, 300, 600, 900, 1200, 1800,
    3600, 7200, 10800, 14400, 21600, 43200, 86400,
    172800, 259200, 432000, 864000,
  ];
  const rawStep = safeMax / Math.max(1, targetSteps);
  const stepSize =
    NICE_STEPS.find((s) => s >= rawStep) ||
    Math.ceil(rawStep / 86400) * 86400;
  const max = Math.ceil(safeMax / stepSize) * stepSize;
  return { stepSize, max };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    DELAY_CATEGORIES,
    STALENESS_CATEGORIES,
    formatDelay,
    formatStaleness,
    getCategory,
    getStalenessCategory,
    computeNiceTimeAxis,
  };
}
