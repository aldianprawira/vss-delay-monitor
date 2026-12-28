const path = require("path");
const nodemailer = require("nodemailer");
const XLSX = require("xlsx");
const { Resvg } = require("@resvg/resvg-js");
const dayjs = require("dayjs");
const utc = require("dayjs/plugin/utc");
const timezone = require("dayjs/plugin/timezone");

dayjs.extend(utc);
dayjs.extend(timezone);

const {
  DEVICE_TZ,
  EMAIL_ENABLED,
  EMAIL_TEST_MODE,
  EMAIL_SEND_HOUR,
  EMAIL_SEND_MINUTE,
  SMTP_HOST,
  SMTP_PORT,
  SMTP_SECURE,
  SMTP_USER,
  SMTP_PASS,
  EMAIL_FROM,
  EMAIL_TO,
  EMAIL_CC,
  EMAIL_TEST_TO,
  EMAIL_TEST_CC,
  DASHBOARD_URL,
} = require("./config");
const { writerPool } = require("./db");
const { createLogger } = require("./logger");

const log = createLogger("daily-email");
const {
  getOrGenerateDailyDowntime,
  getMonthlyDowntime,
} = require("./dailyDowntime");
const { formatDelay, computeNiceTimeAxis } = require("../public/format");

const EMAIL_CHECK_INTERVAL_MS = 60 * 1000;

function escHtml(v) {
  return String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
}

function pct(n, total) {
  return total > 0 ? ((n / total) * 100).toFixed(1) : "0.0";
}

function formatSec(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return s === 0 ? "0s" : formatDelay(s * 1000);
}

function formatKpiDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 3600) return formatSec(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h.toLocaleString()}h${m > 0 ? ` ${m}m` : ""}`;
}

function formatAxisSec(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s === 0) return "0s";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${(s / 3600).toFixed(s >= 36000 ? 0 : 1)}h`;
}

const FONT_REGULAR = path.join(__dirname, "assets/fonts/Roboto-Regular.ttf");
const FONT_BOLD = path.join(__dirname, "assets/fonts/Roboto-Bold.ttf");

function svgToPng(svg) {
  const resvg = new Resvg(svg, {
    fitTo: { mode: "original" },
    font: {
      fontFiles: [FONT_REGULAR, FONT_BOLD],
      loadSystemFonts: false,
      defaultFontFamily: "Roboto",
    },
  });
  return resvg.render().asPng();
}

function polarToCartesian(cx, cy, r, angleDeg) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function describeDonutArc(cx, cy, rOuter, rInner, startAngle, endAngle) {
  const sweep = endAngle - startAngle;
  if (sweep >= 359.99) {
    const mid = startAngle + 180;
    return (
      describeDonutArc(cx, cy, rOuter, rInner, startAngle, mid) +
      " " +
      describeDonutArc(cx, cy, rOuter, rInner, mid, endAngle)
    );
  }
  const p1 = polarToCartesian(cx, cy, rOuter, startAngle);
  const p2 = polarToCartesian(cx, cy, rOuter, endAngle);
  const p3 = polarToCartesian(cx, cy, rInner, endAngle);
  const p4 = polarToCartesian(cx, cy, rInner, startAngle);
  const large = sweep > 180 ? 1 : 0;
  return [
    `M ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`,
    `A ${rOuter} ${rOuter} 0 ${large} 1 ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`,
    `L ${p3.x.toFixed(2)} ${p3.y.toFixed(2)}`,
    `A ${rInner} ${rInner} 0 ${large} 0 ${p4.x.toFixed(2)} ${p4.y.toFixed(2)}`,
    "Z",
  ].join(" ");
}

function renderDoughnutSvg(items, { width = 440, height = 220 } = {}) {
  const total = items.reduce((s, i) => s + Number(i.value || 0), 0);
  const cx = 100;
  const cy = height / 2;
  const rOuter = 78;
  const rInner = 46;

  let arcs = "";
  if (total === 0) {
    arcs = `<path d="${describeDonutArc(cx, cy, rOuter, rInner, 0, 359.99)}" fill="#e2e8f0" />`;
  } else {
    let angle = 0;
    for (const item of items) {
      const val = Number(item.value || 0);
      if (val <= 0) continue;
      const sweep = (val / total) * 360;
      arcs += `<path d="${describeDonutArc(cx, cy, rOuter, rInner, angle, angle + sweep)}" fill="${item.color}" stroke="#ffffff" stroke-width="1.5" />`;
      angle += sweep;
    }
  }

  const startY = cy - ((items.length - 1) * 26) / 2;
  const legend = items
    .map((item, idx) => {
      const y = startY + idx * 26;
      const val = Number(item.value || 0);
      const label = `${item.label}: ${val.toLocaleString()} (${pct(val, total)}%)`;
      return `
        <rect x="206" y="${y - 9}" width="12" height="12" rx="3" fill="${item.color}" />
        <text x="226" y="${y + 1}" font-family="Roboto, Arial, sans-serif" font-size="12.5" fill="#1e293b">${escHtml(label)}</text>
      `;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="100%" height="100%" fill="#ffffff" />
    ${arcs}
    <text x="${cx}" y="${cy - 3}" text-anchor="middle" font-family="Roboto, Arial, sans-serif" font-size="20" font-weight="700" fill="#0f172a">${total.toLocaleString()}</text>
    <text x="${cx}" y="${cy + 14}" text-anchor="middle" font-family="Roboto, Arial, sans-serif" font-size="11" fill="#64748b">devices</text>
    ${legend}
  </svg>`;
}

function renderSingleBarSvg(
  points,
  { width = 888, height = 250, color = "#dc2626" } = {},
) {
  const padL = 56;
  const padR = 16;
  const padT = 18;
  const padB = 34;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const rawMax = Math.max(1, ...points.map((p) => Number(p.value || 0)));
  const { stepSize, max: maxVal } = computeNiceTimeAxis(rawMax, 4);
  let gridLines = "";
  for (let val = 0; val <= maxVal; val += stepSize) {
    const y = padT + plotH - (plotH * val) / maxVal;
    gridLines += `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-width="1" />
      <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-family="Roboto, Arial, sans-serif" font-size="11" fill="#64748b">${escHtml(formatAxisSec(val))}</text>
    `;
  }

  const slotW = points.length > 0 ? plotW / points.length : plotW;
  const barW = Math.max(6, Math.min(26, slotW * 0.68));
  const stepLabel = points.length > 24 ? 2 : 1;

  let bars = "";
  let xLabels = "";
  points.forEach((p, idx) => {
    const cx = padL + idx * slotW + slotW / 2;
    const val = Number(p.value || 0);
    const barH = (val / maxVal) * plotH;
    const y = padT + plotH - barH;
    const fill = p.muted ? "#e2e8f0" : color;
    if (barH > 0) {
      bars += `<rect x="${(cx - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, barH).toFixed(1)}" rx="3" fill="${fill}" />`;
    } else if (p.muted) {
      bars += `<rect x="${(cx - barW / 2).toFixed(1)}" y="${(padT + plotH - 3).toFixed(1)}" width="${barW.toFixed(1)}" height="3" rx="1" fill="#e2e8f0" />`;
    }

    if (idx % stepLabel === 0 || idx === points.length - 1) {
      xLabels += `<text x="${cx.toFixed(1)}" y="${height - 12}" text-anchor="middle" font-family="Roboto, Arial, sans-serif" font-size="10.5" fill="#64748b">${escHtml(p.label)}</text>`;
    }
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="100%" height="100%" fill="#ffffff" />
    ${gridLines}
    ${bars}
    ${xLabels}
  </svg>`;
}

function buildDowntimeExcel(daily) {
  const wb = XLSX.utils.book_new();
  const deviceRows = (daily.devices || []).map((d) => ({
    Device: d.deviceName || "-",
    "Device ID": String(d.deviceId),
    Incidents: Number(d.incidents || 0),
    "Downtime (sec)": Number(d.downtimeSec || 0),
    Downtime: formatSec(d.downtimeSec),
  }));
  const ws1 = XLSX.utils.json_to_sheet(deviceRows, {
    header: ["Device", "Device ID", "Incidents", "Downtime (sec)", "Downtime"],
  });
  ws1["!cols"] = [
    { wch: 28 },
    { wch: 24 },
    { wch: 12 },
    { wch: 16 },
    { wch: 18 },
  ];
  XLSX.utils.book_append_sheet(wb, ws1, "By Device");

  const hourlyRows = (daily.hourly || []).map((h) => ({
    Hour: `${String(h.hour).padStart(2, "0")}:00 WIB`,
    Incidents: Number(h.incidents || 0),
    "Downtime (sec)": Number(h.downtimeSec || 0),
    Downtime: formatSec(h.downtimeSec),
  }));
  const ws2 = XLSX.utils.json_to_sheet(hourlyRows, {
    header: ["Hour", "Incidents", "Downtime (sec)", "Downtime"],
  });
  ws2["!cols"] = [{ wch: 14 }, { wch: 12 }, { wch: 16 }, { wch: 18 }];
  XLSX.utils.book_append_sheet(wb, ws2, "Hourly Breakdown");

  const noDataRows = (daily.noDataDevices || []).map((d) => ({
    Device: d.deviceName || "-",
    "Device ID": String(d.deviceId),
    "Last Ignition":
      d.lastIgnition === 1 ? "ON" : d.lastIgnition === 0 ? "OFF" : "-",
    "Last Location":
      d.lastLocation === 1
        ? "VALID"
        : d.lastLocation === 0
          ? "INVALID"
          : "-",
    "Last DTU": d.lastDtu
      ? new Date(d.lastDtu).toLocaleString("en-GB", { timeZone: DEVICE_TZ })
      : "-",
    "Last Seen": d.lastReceived
      ? new Date(d.lastReceived).toLocaleString("en-GB", { timeZone: DEVICE_TZ })
      : "-",
  }));
  const ws3 = XLSX.utils.json_to_sheet(noDataRows, {
    header: [
      "Device",
      "Device ID",
      "Last Ignition",
      "Last Location",
      "Last DTU",
      "Last Seen",
    ],
  });
  ws3["!cols"] = [
    { wch: 28 },
    { wch: 24 },
    { wch: 14 },
    { wch: 14 },
    { wch: 22 },
    { wch: 22 },
  ];
  XLSX.utils.book_append_sheet(wb, ws3, "No Data All Day");

  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

function computeDistribution(devices = []) {
  let cLt1h = 0;
  let c1to6h = 0;
  let cGt6h = 0;

  for (const d of devices) {
    const s = Number(d.downtimeSec) || 0;
    if (s < 3600) cLt1h++;
    else if (s < 21600) c1to6h++;
    else cGt6h++;
  }

  return [
    { label: "< 1h", value: cLt1h, color: "#059669" },
    { label: "1-6h", value: c1to6h, color: "#d97706" },
    { label: "> 6h", value: cGt6h, color: "#dc2626" },
  ];
}

async function buildDailyEmailPayload(dateStr) {
  const targetDate =
    dateStr ||
    dayjs().tz(DEVICE_TZ).subtract(1, "day").format("YYYY-MM-DD");
  const monthStr = targetDate.slice(0, 7);

  const [daily, monthly] = await Promise.all([
    getOrGenerateDailyDowntime(targetDate),
    getMonthlyDowntime(monthStr),
  ]);

  const distPiePng = svgToPng(
    renderDoughnutSvg(computeDistribution(daily.devices || [])),
  );

  const hourly =
    Array.isArray(daily.hourly) && daily.hourly.length > 0
      ? daily.hourly
      : Array.from({ length: 24 }, (_, hour) => ({
          hour,
          downtimeSec: 0,
          incidents: 0,
        }));

  const hourlyBarPng = svgToPng(
    renderSingleBarSvg(
      hourly.map((h) => ({
        label: String(h.hour).padStart(2, "0"),
        value: Number(h.downtimeSec || 0),
      })),
      { color: "#dc2626" },
    ),
  );

  const dailyTrendPng = svgToPng(
    renderSingleBarSvg(
      (monthly.daily || []).map((d) => ({
        label: String(d.day).padStart(2, "0"),
        value: d.captured ? Number(d.downtimeSec || 0) : 0,
        muted: !d.captured,
      })),
      { color: "#dc2626" },
    ),
  );

  const downtimeXlsx = buildDowntimeExcel(daily);

  return {
    date: daily.date,
    month: monthly.month,
    daily,
    monthly,
    images: {
      distPiePng,
      hourlyBarPng,
      dailyTrendPng,
    },
    excels: {
      downtimeFilename: `daily-downtime_${daily.date}.xlsx`,
      downtimeBuffer: downtimeXlsx,
    },
  };
}

function buildEmailHtml(payload, { inlineDataUri = false, isTest = false } = {}) {
  const { date, month, daily, images } = payload;
  const t = daily.totals || {};
  const o = daily.outages || {};
  const devicesCount = Number(t.devices || 0);
  const withDtCount = Number(t.devicesWithDowntime || 0);
  const noDataCount = Number(
    t.noDataDevices ?? (daily.noDataDevices || []).length,
  );
  const incidentsCount = Number(t.totalIncidents || 0);
  const totalSec = Number(t.totalDowntimeSec || 0);
  const affectedMin = Number(o.totalAffectedMin || 0);

  const topDowntimeRows = (daily.devices || [])
    .slice()
    .sort((a, b) => Number(b.downtimeSec) - Number(a.downtimeSec))
    .slice(0, 10)
    .map(
      (d) => `<tr>
        <td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#0f172a;">${escHtml(d.deviceName || d.deviceId || "-")}</td>
        <td align="right" style="padding:6px 8px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#334155;">${Number(d.incidents || 0).toLocaleString()}</td>
        <td align="right" style="padding:6px 8px;border-bottom:1px solid #f1f5f9;font-size:12px;font-weight:700;color:${Number(d.downtimeSec) > 0 ? "#b91c1c" : "#334155"};">${escHtml(formatSec(d.downtimeSec))}</td>
      </tr>`,
    )
    .join("");

  const imgSrc = (cid, buf) =>
    inlineDataUri
      ? `data:image/png;base64,${buf.toString("base64")}`
      : `cid:${cid}`;

  const testBanner = isTest
    ? `<div style="background:#fef3c7;border:1px solid #f59e0b;color:#92400e;padding:10px 14px;border-radius:8px;margin-bottom:12px;font-size:13px;">
        <strong>[TEST MODE]</strong> This is a test dispatch of the Daily Downtime report email.
       </div>`
    : "";

  const outageParts = [];
  if (o.serverDownMin > 0) outageParts.push(`<strong>${o.serverDownMin}m</strong> server/DB down`);
  if (o.wsDownMin > 0) outageParts.push(`<strong>${o.wsDownMin}m</strong> WS disconnected`);
  if (o.vssSilentMin > 0) outageParts.push(`<strong>${o.vssSilentMin}m</strong> VSS silent`);

  const outageBanner =
    outageParts.length > 0
      ? `<div style="background:#fff7ed;border:1px solid #fdba74;color:#9a3412;padding:10px 14px;border-radius:8px;margin-bottom:12px;font-size:13px;">
          <strong>Ingest gap detected on ${escHtml(date)}:</strong> ${outageParts.join(" &middot; ")}. Device downtime may include these gaps.
         </div>`
      : "";

  const dashboardLink = DASHBOARD_URL
    ? `<a href="${escHtml(DASHBOARD_URL)}/daily-downtime.html?date=${encodeURIComponent(date)}" style="color:#2563eb;text-decoration:none;font-weight:600;">Open Dashboard &rarr;</a>`
    : "";

  return `<!doctype html>
<html>
<head><meta charset="utf-8" /></head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#f1f5f9" style="background-color:#f1f5f9;">
    <tr>
      <td align="center" style="padding:24px 16px;">
        <table role="presentation" width="920" align="center" cellspacing="0" cellpadding="0" style="width:100%;max-width:920px;margin:0 auto;">
          <tr>
            <td>
              ${testBanner}
              ${outageBanner}
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td>
                    <h1 style="margin:0;font-size:22px;color:#0f172a;">Daily Downtime Report</h1>
                    <div style="margin-top:4px;font-size:13px;color:#475569;">
                      Report Date: <strong>${escHtml(date)}</strong> (WIB) &middot; TJ rule (ignition ON &amp; valid GPS, gap &gt; 5s)
                    </div>
                  </td>
                  <td align="right" style="vertical-align:middle;font-size:13px;">
                    ${dashboardLink}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr><td height="16" style="height:16px;font-size:0;line-height:0;">&nbsp;</td></tr>
          <tr>
            <td>
              <!-- KPI Cards -->
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td width="24%" style="background-color:#ffffff;border:1px solid #e2e8f0;border-top:3px solid #2563eb;border-radius:10px;padding:14px;vertical-align:top;">
                    <div style="font-size:11px;color:#64748b;font-weight:600;">Devices evaluated</div>
                    <div style="font-size:24px;font-weight:700;color:#0f172a;margin:6px 0;">${devicesCount.toLocaleString()}</div>
                    <div style="font-size:11px;color:#64748b;">${withDtCount.toLocaleString()} w/ downtime &middot; ${noDataCount.toLocaleString()} no data</div>
                  </td>
                  <td width="12" style="width:12px;font-size:0;line-height:0;">&nbsp;</td>
                  <td width="24%" style="background-color:#ffffff;border:1px solid #e2e8f0;border-top:3px solid ${incidentsCount > 0 ? "#d97706" : "#16a34a"};border-radius:10px;padding:14px;vertical-align:top;">
                    <div style="font-size:11px;color:#64748b;font-weight:600;">Total incidents</div>
                    <div style="font-size:24px;font-weight:700;color:#0f172a;margin:6px 0;">${incidentsCount.toLocaleString()}</div>
                    <div style="font-size:11px;color:#64748b;">gap &gt; 5s</div>
                  </td>
                  <td width="12" style="width:12px;font-size:0;line-height:0;">&nbsp;</td>
                  <td width="24%" style="background-color:#ffffff;border:1px solid #e2e8f0;border-top:3px solid ${totalSec > 0 ? "#dc2626" : "#16a34a"};border-radius:10px;padding:14px;vertical-align:top;">
                    <div style="font-size:11px;color:#64748b;font-weight:600;">Total downtime</div>
                    <div style="font-size:24px;font-weight:700;color:#0f172a;margin:6px 0;">${escHtml(formatKpiDuration(totalSec))}</div>
                    <div style="font-size:11px;color:#64748b;">${totalSec.toLocaleString()} sec</div>
                  </td>
                  <td width="12" style="width:12px;font-size:0;line-height:0;">&nbsp;</td>
                  <td width="24%" style="background-color:#ffffff;border:1px solid #e2e8f0;border-top:3px solid ${affectedMin > 0 ? "#d97706" : "#16a34a"};border-radius:10px;padding:14px;vertical-align:top;">
                    <div style="font-size:11px;color:#64748b;font-weight:600;">Ingest gaps</div>
                    <div style="font-size:24px;font-weight:700;color:#0f172a;margin:6px 0;">${affectedMin.toLocaleString()}m</div>
                    <div style="font-size:11px;color:#64748b;">${o.serverDownMin || 0}m srv &middot; ${o.wsDownMin || 0}m WS &middot; ${o.vssSilentMin || 0}m VSS</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr><td height="16" style="height:16px;font-size:0;line-height:0;">&nbsp;</td></tr>
          <tr>
            <td>
              <!-- Distribution + Top 10 -->
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td width="49%" style="background-color:#ffffff;border:1px solid #e2e8f0;border-radius:10px;padding:16px;vertical-align:top;">
                    <div style="font-size:14px;font-weight:700;color:#0f172a;margin-bottom:10px;">Downtime distribution (${escHtml(date)})</div>
                    <img src="${imgSrc("dist-pie", images.distPiePng)}" width="420" alt="Downtime distribution" style="width:100%;max-width:440px;height:auto;display:block;" />
                  </td>
                  <td width="16" style="width:16px;font-size:0;line-height:0;">&nbsp;</td>
                  <td width="49%" style="background-color:#ffffff;border:1px solid #e2e8f0;border-radius:10px;padding:16px;vertical-align:top;">
                    <div style="font-size:14px;font-weight:700;color:#0f172a;margin-bottom:8px;">Top 10 highest downtime devices</div>
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
                      <thead>
                        <tr style="background:#f8fafc;">
                          <th align="left" style="padding:6px 8px;border-bottom:1px solid #e2e8f0;font-size:11px;color:#64748b;">Device</th>
                          <th align="right" style="padding:6px 8px;border-bottom:1px solid #e2e8f0;font-size:11px;color:#64748b;">Incidents</th>
                          <th align="right" style="padding:6px 8px;border-bottom:1px solid #e2e8f0;font-size:11px;color:#64748b;">Downtime</th>
                        </tr>
                      </thead>
                      <tbody>
                        ${topDowntimeRows || `<tr><td colspan="3" style="padding:8px;font-size:12px;color:#64748b;text-align:center;">No downtime records</td></tr>`}
                      </tbody>
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr><td height="16" style="height:16px;font-size:0;line-height:0;">&nbsp;</td></tr>
          <tr>
            <td>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="background-color:#ffffff;border:1px solid #e2e8f0;border-radius:10px;padding:16px;">
                    <div style="font-size:14px;font-weight:700;color:#0f172a;margin-bottom:10px;">Hourly downtime (00:00 &ndash; 23:00 WIB)</div>
                    <img src="${imgSrc("hourly-bar", images.hourlyBarPng)}" width="888" alt="Hourly downtime" style="width:100%;height:auto;display:block;" />
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr><td height="16" style="height:16px;font-size:0;line-height:0;">&nbsp;</td></tr>
          <tr>
            <td>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="background-color:#ffffff;border:1px solid #e2e8f0;border-radius:10px;padding:16px;">
                    <div style="font-size:14px;font-weight:700;color:#0f172a;margin-bottom:10px;">Daily downtime trend (${escHtml(month)})</div>
                    <img src="${imgSrc("daily-trend", images.dailyTrendPng)}" width="888" alt="Daily downtime trend" style="width:100%;height:auto;display:block;" />
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr><td height="12" style="height:12px;font-size:0;line-height:0;">&nbsp;</td></tr>
          <tr>
            <td align="center" style="font-size:12px;color:#64748b;">
              Attached: <strong>${escHtml(payload.excels.downtimeFilename)}</strong>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

async function ensureEmailLogTable() {
  await writerPool.query(`
    CREATE TABLE IF NOT EXISTS daily_email_logs (
      report_date DATE PRIMARY KEY,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      recipients TEXT,
      status TEXT NOT NULL
    )
  `);
}

function createTransporter() {
  const opts = {
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    tls: { rejectUnauthorized: false },
  };
  if (SMTP_USER && SMTP_PASS) {
    opts.auth = { user: SMTP_USER, pass: SMTP_PASS };
  }
  return nodemailer.createTransport(opts);
}

async function renderDailyEmailPreview(dateStr, { isTest = EMAIL_TEST_MODE } = {}) {
  const payload = await buildDailyEmailPayload(dateStr);
  return buildEmailHtml(payload, { inlineDataUri: true, isTest });
}

async function sendDailySummaryEmail(
  dateStr,
  { to, isTest = EMAIL_TEST_MODE, force = false } = {},
) {
  const targetDate =
    dateStr ||
    dayjs().tz(DEVICE_TZ).subtract(1, "day").format("YYYY-MM-DD");

  const recipients = (
    to ||
    (isTest ? EMAIL_TEST_TO : EMAIL_TO)
  ).trim();
  if (!recipients) {
    throw new Error(
      isTest
        ? "EMAIL_TEST_TO is not configured"
        : "EMAIL_TO is not configured",
    );
  }

  let claimedProdRow = false;
  if (!isTest && !force) {
    await ensureEmailLogTable();
    const { rowCount } = await writerPool.query(
      `INSERT INTO daily_email_logs (report_date, recipients, status)
       VALUES ($1::date, $2, 'sending')
       ON CONFLICT (report_date) DO NOTHING`,
      [targetDate, recipients],
    );
    if (rowCount === 0) {
      return { skipped: true, reason: "already_sent", date: targetDate };
    }
    claimedProdRow = true;
  }

  try {
    const payload = await buildDailyEmailPayload(targetDate);
    const html = buildEmailHtml(payload, { inlineDataUri: false, isTest });
    const subjectPrefix = isTest ? "[TEST] " : "";
    const subject = `${subjectPrefix}VSS Daily Downtime Report - ${payload.date}`;

    const ccRecipients = isTest ? EMAIL_TEST_CC : EMAIL_CC;
    const transporter = createTransporter();
    const info = await transporter.sendMail({
      from: EMAIL_FROM,
      to: recipients,
      ...(ccRecipients ? { cc: ccRecipients } : {}),
      subject,
      html,
      attachments: [
        {
          filename: "dist-pie.png",
          content: payload.images.distPiePng,
          cid: "dist-pie",
        },
        {
          filename: "hourly-bar.png",
          content: payload.images.hourlyBarPng,
          cid: "hourly-bar",
        },
        {
          filename: "daily-trend.png",
          content: payload.images.dailyTrendPng,
          cid: "daily-trend",
        },
        {
          filename: payload.excels.downtimeFilename,
          content: payload.excels.downtimeBuffer,
        },
      ],
    });

    if (claimedProdRow) {
      await writerPool.query(
        `UPDATE daily_email_logs SET status = 'sent', sent_at = NOW() WHERE report_date = $1::date`,
        [targetDate],
      );
    }

    return {
      skipped: false,
      date: payload.date,
      recipients,
      isTest,
      messageId: info.messageId,
    };
  } catch (err) {
    if (claimedProdRow) {
      await writerPool
        .query(
          `DELETE FROM daily_email_logs WHERE report_date = $1::date AND status = 'sending'`,
          [targetDate],
        )
        .catch(() => {});
    }
    throw err;
  }
}

function startDailyEmailScheduler() {
  if (!EMAIL_ENABLED) {
    log.info("Scheduler disabled (EMAIL_ENABLED != true)");
    return;
  }

  let running = false;
  let lastTestSentDate = null;

  async function tick() {
    if (running) return;
    running = true;
    try {
      const nowWib = dayjs().tz(DEVICE_TZ);
      const targetMinutes = EMAIL_SEND_HOUR * 60 + EMAIL_SEND_MINUTE;
      const currentMinutes = nowWib.hour() * 60 + nowWib.minute();
      if (currentMinutes < targetMinutes) return;

      const yesterday = nowWib.subtract(1, "day").format("YYYY-MM-DD");
      if (EMAIL_TEST_MODE && lastTestSentDate === yesterday) return;

      const result = await sendDailySummaryEmail(yesterday, {
        isTest: EMAIL_TEST_MODE,
      });
      if (!result.skipped) {
        if (EMAIL_TEST_MODE) lastTestSentDate = yesterday;
        log.info(
          `Sent ${result.isTest ? "[TEST] " : ""}report for ${result.date} to ${result.recipients}`,
        );
      }
    } catch (err) {
      log.error("Scheduled send failed:", err.message);
    } finally {
      running = false;
    }
  }

  tick();
  setInterval(tick, EMAIL_CHECK_INTERVAL_MS);
  log.info(
    `Scheduler active (${String(EMAIL_SEND_HOUR).padStart(2, "0")}:${String(EMAIL_SEND_MINUTE).padStart(2, "0")} WIB, testMode=${EMAIL_TEST_MODE})`,
  );
}

module.exports = {
  renderDailyEmailPreview,
  sendDailySummaryEmail,
  startDailyEmailScheduler,
};
