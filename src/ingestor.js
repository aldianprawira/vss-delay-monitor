const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");
const dayjs = require("dayjs");
const utc = require("dayjs/plugin/utc");
const timezone = require("dayjs/plugin/timezone");
const { ProxyAgent, fetch: proxyFetch } = require("undici");
const { HttpsProxyAgent } = require("https-proxy-agent");

dayjs.extend(utc);
dayjs.extend(timezone);

const {
  PROXY_URL,
  LOGIN_URL,
  LOGIN_USERNAME,
  LOGIN_PASSWORD,
  LOGIN_LANG,
  LOGIN_CLIENT,
  LOGIN_TIMEOUT_MS,
  TOKEN_TTL_MS,
  TOKEN_REFRESH_MARGIN_MS,
  WS_SOURCE_URL,
  WS_HANDSHAKE_TIMEOUT_MS,
  WS_PING_INTERVAL_MS,
  WS_APP_HEARTBEAT_INTERVAL_MS,
  WS_ACTIVITY_TIMEOUT_MS,
  WS_DATA_SILENCE_RECONNECT_MS,
  AUTH_REJECT_GRACE_MS,
  DEVICE_TZ,
  ACTION_AUTH,
  ACTION_DEVICE_DATA,
  ACTION_HEARTBEAT,
} = require("./config");
const {
  stats,
  ingest,
  recordInvalid,
  enqueueRecord,
  incrementTraffic,
} = require("./state");
const { createLogger, createThrottledLogger } = require("./logger");

const log = createLogger("ingestor");
const logMsgError = createThrottledLogger(log.error, 15000);

const proxyDispatcher = PROXY_URL ? new ProxyAgent(PROXY_URL) : undefined;
const proxyWsAgent = PROXY_URL ? new HttpsProxyAgent(PROXY_URL) : undefined;

const LOGIN_COOLDOWN_MS = 5 * 60 * 1000;
const CLEAR_AUTH_AFTER_FAILURES = 5;
const AUTH_CACHE_PATH = path.join(__dirname, "../.auth-cache.json");

let cachedAuth = null;
let lastLoginAt = 0;
let lastLoginAttemptAt = 0;
let consecutiveFailures = 0;
let loginInFlight = null;

function isTokenExpiringSoon() {
  if (!cachedAuth || !lastLoginAt) return true;
  return Date.now() - lastLoginAt >= Math.max(TOKEN_TTL_MS - TOKEN_REFRESH_MARGIN_MS, 0);
}

function isTokenHardExpired() {
  if (!cachedAuth || !lastLoginAt) return true;
  return Date.now() - lastLoginAt >= TOKEN_TTL_MS;
}

function loadAuthCache() {
  try {
    if (!fs.existsSync(AUTH_CACHE_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(AUTH_CACHE_PATH, "utf8"));
    if (typeof raw?.lastLoginAt === "number") {
      lastLoginAt = raw.lastLoginAt;
    }
    if (raw?.token && raw?.pid) {
      cachedAuth = { token: raw.token, pid: raw.pid };
      log.info("Loaded cached WebSocket auth credentials from disk.");
    }
  } catch (err) {
    log.warn("Failed to read auth cache:", err.message);
  }
}

function saveAuthCache() {
  try {
    const payload = {
      token: cachedAuth?.token || null,
      pid: cachedAuth?.pid || null,
      lastLoginAt,
    };
    fs.writeFileSync(AUTH_CACHE_PATH, JSON.stringify(payload, null, 2), "utf8");
  } catch (err) {
    log.warn("Failed to write auth cache:", err.message);
  }
}

function clearAuthCache() {
  cachedAuth = null;
  saveAuthCache();
}

loadAuthCache();

async function login() {
  const httpFetch = PROXY_URL ? proxyFetch : fetch;
  const res = await httpFetch(LOGIN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS),
    dispatcher: proxyDispatcher,
    body: JSON.stringify({
      username: LOGIN_USERNAME,
      password: LOGIN_PASSWORD,
      lang: LOGIN_LANG,
      client: LOGIN_CLIENT,
    }),
  });

  if (!res.ok) throw new Error(`Login HTTP ${res.status}`);

  let data;
  try {
    data = await res.json();
  } catch (_) {
    throw new Error("Login response is not valid JSON");
  }
  if (data.status !== 10000) {
    throw new Error(`Login failed: [${data.status}] ${data.msg}`);
  }
  const token = data.data?.token;
  const pid = data.data?.pid;
  if (!token || !pid) {
    throw new Error("Missing token or pid in successful login response.");
  }
  log.info("Login successful, token and pid acquired.");
  return { token, pid };
}

async function getAuthCredentials() {
  if (cachedAuth && !isTokenExpiringSoon()) return cachedAuth;
  if (loginInFlight) return loginInFlight;

  const elapsedSinceAttempt = Date.now() - lastLoginAttemptAt;
  if (elapsedSinceAttempt < LOGIN_COOLDOWN_MS) {
    if (cachedAuth && !isTokenHardExpired()) {
      return cachedAuth;
    }
    const err = new Error("login cooldown active");
    err.cooldownMs = LOGIN_COOLDOWN_MS - elapsedSinceAttempt;
    throw err;
  }

  lastLoginAttemptAt = Date.now();
  loginInFlight = login()
    .then((auth) => {
      cachedAuth = auth;
      lastLoginAt = Date.now();
      saveAuthCache();
      return cachedAuth;
    })
    .finally(() => {
      loginInFlight = null;
    });

  return loginInFlight;
}

function getReconnectDelayMs() {
  // Reconnect immediately after a previously healthy connection drops; use fast backoff for subsequent WS retries.
  if (consecutiveFailures === 0) return 0;
  const base = Math.min(5000 * 2 ** (consecutiveFailures - 1), 60000);
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

function parseIgnition(rawKey) {
  if (rawKey === undefined || rawKey === null || rawKey === "") return null;
  if (rawKey === true || Number(rawKey) === 1) return 1;
  if (rawKey === false || Number(rawKey) === 0) return 0;
  return null;
}

function parseHasLocation(location) {
  const rawLat = location?.latitude;
  const rawLon = location?.longitude;
  if (rawLat === undefined || rawLat === null || String(rawLat).trim() === "") {
    return 0;
  }
  if (rawLon === undefined || rawLon === null || String(rawLon).trim() === "") {
    return 0;
  }

  const lat = Number(rawLat);
  const lon = Number(rawLon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return 0;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return 0;
  if (lat === 0 && lon === 0) return 0;

  return 1;
}

function parseDeviceMessage(payload, receivedAt) {
  if (
    payload.deviceID === undefined ||
    payload.deviceID === null ||
    payload.deviceID === ""
  ) {
    return { error: "deviceId" };
  }
  // Reject missing dtu explicitly because dayjs.tz(undefined) defaults to the current time, producing a false 0ms delay.
  if (
    payload.dtu === undefined ||
    payload.dtu === null ||
    payload.dtu === ""
  ) {
    return { error: "dtu" };
  }

  let dtuEpoch;
  try {
    dtuEpoch = dayjs.tz(payload.dtu, DEVICE_TZ).valueOf();
  } catch (_) {
    return { error: "dtu" };
  }
  if (!Number.isFinite(dtuEpoch)) return { error: "dtu" };

  return {
    deviceId: String(payload.deviceID),
    deviceName: payload.ext?.deviceName || null,
    dtu: new Date(dtuEpoch),
    receivedAt: new Date(receivedAt),
    delayMs: receivedAt - dtuEpoch,
    ignition: parseIgnition(payload.basic?.key),
    hasLocation: parseHasLocation(payload.location),
  };
}

function handleMessage(raw, ws, connectionState) {
  const receivedAt = Date.now();
  ingest.lastMessageAt = receivedAt;

  let msg;
  try {
    msg = JSON.parse(raw);
  } catch (_) {
    recordInvalid("json");
    return;
  }
  if (!msg || typeof msg !== "object") {
    recordInvalid("shape");
    return;
  }

  incrementTraffic(msg.action);

  if (msg.action !== ACTION_DEVICE_DATA) {
    if (msg.action === ACTION_AUTH) {
      if (msg.status === "success") {
        connectionState.authOk = true;
        log.info("WebSocket authentication succeeded.");
      } else if (msg.status) {
        log.warn(
          `WebSocket authentication rejected (status=${msg.status}); clearing token and re-authenticating.`,
        );
        ingest.lastError = `auth rejected: ${msg.status}`;
        clearAuthCache();
        // Upstream auth responses may use non-standard status strings even when telemetry still flows.
        setTimeout(() => {
          if (!connectionState.gotData) ws.terminate();
        }, AUTH_REJECT_GRACE_MS);
      }
    }
    return;
  }

  ingest.lastDataAt = receivedAt;
  if (!connectionState.gotData) {
    connectionState.gotData = true;
    log.info("First data packet received (stream active).");
  }
  if (!msg.payload) return;

  const record = parseDeviceMessage(msg.payload, receivedAt);
  if (!record || record.error) {
    recordInvalid(record?.error || "parseError");
    return;
  }
  enqueueRecord(record);
}

async function connectWebSocket() {
  ingest.wsState = "connecting";

  let auth;
  try {
    auth = await getAuthCredentials();
  } catch (err) {
    ingest.wsState = "disconnected";
    if (err.cooldownMs) {
      ingest.lastError = `login cooldown (${Math.ceil(err.cooldownMs / 1000)}s remaining)`;
      log.info(
        `Login cooldown active. Waiting ${Math.ceil(err.cooldownMs / 1000)}s before re-authenticating...`,
      );
      setTimeout(startIngestor, err.cooldownMs);
      return;
    }
    consecutiveFailures++;
    ingest.lastError = `login failed: ${err.message}`;
    const delay = LOGIN_COOLDOWN_MS;
    log.error(
      `Login failed: ${err.message}. Retrying in ${Math.round(delay / 1000)}s...`,
    );
    setTimeout(startIngestor, delay);
    return;
  }

  const ws = new WebSocket(WS_SOURCE_URL, {
    handshakeTimeout: WS_HANDSHAKE_TIMEOUT_MS,
    agent: proxyWsAgent,
  });
  const connectionState = { gotData: false, authOk: false };
  let lastActivityAt = Date.now();
  let heartbeatTimer = null;
  let appHeartbeatTimer = null;

  ws.on("open", () => {
    log.info("Connected to WebSocket, sending authentication...");
    ingest.wsState = "connected";
    ingest.connectedAt = Date.now();
    lastActivityAt = Date.now();

    ws.send(
      JSON.stringify({
        action: ACTION_AUTH,
        payload: {
          username: LOGIN_USERNAME,
          pid: auth.pid,
          token: auth.token,
        },
      }),
    );

    appHeartbeatTimer = setInterval(async () => {
      if (ws.readyState !== WebSocket.OPEN) return;
      let activeAuth = cachedAuth || auth;
      if (isTokenExpiringSoon()) {
        try {
          activeAuth = await getAuthCredentials();
        } catch (err) {
          log.warn("Proactive token refresh failed:", err.message);
        }
      }
      if (ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(
          JSON.stringify({
            action: ACTION_HEARTBEAT,
            payload: {
              username: LOGIN_USERNAME,
              token: activeAuth.token,
            },
          }),
        );
      } catch (_) {}
    }, WS_APP_HEARTBEAT_INTERVAL_MS);

    heartbeatTimer = setInterval(() => {
      const now = Date.now();

      if (now - lastActivityAt > WS_ACTIVITY_TIMEOUT_MS) {
        log.error(
          `No WebSocket activity for ${Math.round((now - lastActivityAt) / 1000)}s; terminating connection.`,
        );
        ingest.lastError = "watchdog: connection unresponsive";
        ws.terminate();
        return;
      }

      if (WS_DATA_SILENCE_RECONNECT_MS > 0) {
        const lastDataOrConnect = Math.max(
          ingest.connectedAt || 0,
          ingest.lastDataAt || 0,
        );
        if (now - lastDataOrConnect > WS_DATA_SILENCE_RECONNECT_MS) {
          log.error(
            `No data received for ${Math.round((now - lastDataOrConnect) / 1000)}s on active connection; reconnecting.`,
          );
          ingest.lastError = "watchdog: data stream stalled";
          ws.terminate();
          return;
        }
      }

      try {
        ws.ping();
      } catch (_) {}
    }, WS_PING_INTERVAL_MS);
  });

  ws.on("pong", () => {
    lastActivityAt = Date.now();
  });

  ws.on("message", (raw) => {
    lastActivityAt = Date.now();
    try {
      handleMessage(raw, ws, connectionState);
    } catch (err) {
      recordInvalid("parseError");
      logMsgError("Failed to process WebSocket message:", err.message);
    }
  });

  ws.on("close", (code, reason) => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (appHeartbeatTimer) clearInterval(appHeartbeatTimer);
    const uptimeSec = ingest.connectedAt
      ? Math.round((Date.now() - ingest.connectedAt) / 1000)
      : 0;
    const reasonText = reason ? reason.toString().trim() : "";
    ingest.wsState = "disconnected";
    ingest.lastCloseAt = Date.now();
    ingest.reconnects++;

    if (connectionState.gotData || connectionState.authOk) {
      consecutiveFailures = 0;
    } else {
      consecutiveFailures++;
      // Force re-login after repeated failed handshakes in case the cached token expired silently.
      if (consecutiveFailures >= CLEAR_AUTH_AFTER_FAILURES) clearAuthCache();
    }

    const delay = getReconnectDelayMs();
    const meta = `code=${code}${reasonText ? ` reason="${reasonText}"` : ""} uptime=${uptimeSec}s`;
    log.warn(
      delay === 0
        ? `WebSocket disconnected (${meta}), reconnecting immediately...`
        : `WebSocket disconnected (${meta}), reconnecting in ${Math.round(delay / 1000)}s...`,
    );
    setTimeout(startIngestor, delay);
  });

  ws.on("error", (err) => {
    ingest.lastError = `ws error: ${err.message}`;
    log.error("WS error:", err.message);
  });
}

function startIngestor() {
  connectWebSocket().catch((err) => {
    log.error("connectWebSocket error:", err.message);
    ingest.wsState = "disconnected";
    ingest.lastError = `connect error: ${err.message}`;
    consecutiveFailures++;
    setTimeout(startIngestor, getReconnectDelayMs());
  });
}

module.exports = { startIngestor };
