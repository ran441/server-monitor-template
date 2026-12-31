/**
 * server-monitor Cloudflare Worker 核心（纯 ESM，零运行依赖）
 * 3 表：servers（单行状态/基线/告警/快照）｜metrics（35 天分钟流水）｜meta（全局配额/槽位）
 */
import defaultConfig from "../config.json" with { type: "json" };
import { renderDashboardHTML, renderLoginHTML } from "./dashboard.js";

const SERVER_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_BODY_BYTES = 32768;
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const DASH_COOKIE = "sm_dash";
const AGG_COLS = `COUNT(*) AS samples, ROUND(AVG(cpu_pct), 2) AS cpu_avg, MAX(cpu_pct) AS cpu_max,
  MAX(steal_pct) AS steal_max, MIN(mem_avail_mb) AS mem_avail_min, ROUND(AVG(mem_used_pct), 2) AS mem_used_avg,
  MAX(disk_used_pct) AS disk_max, COALESCE(SUM(tx_bytes), 0) AS tx_bytes, COALESCE(SUM(rx_bytes), 0) AS rx_bytes,
  COALESCE(SUM(alert_count), 0) AS alert_count, COALESCE(SUM(reboot_count), 0) AS reboot_count`;
const RANGE_SPEC = {
  "1h": [3600, 60],
  "6h": [21600, 300],
  "24h": [86400, 300],
  "7d": [604800, 300],
  "30d": [2592000, 3600],
};

const hasOwn = (o, k) => Boolean(o && Object.prototype.hasOwnProperty.call(o, k));
const enc = new TextEncoder();
const numOrNull = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const nonNeg = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const isObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
const safeObj = (raw) => { try { const p = JSON.parse(raw); return isObj(p) ? p : {}; } catch { return {}; } };
const maxOpt = (a, b) => (a === null ? b : b === null ? a : Math.max(a, b));
const minOpt = (a, b) => (a === null ? b : b === null ? a : Math.min(a, b));
const pad2 = (n) => String(n).padStart(2, "0");

const jsonResp = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
const htmlResp = (html, status = 200) =>
  new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
const cookieRedirect = (val, maxAge) =>
  new Response(null, {
    status: 302,
    headers: {
      Location: "/dashboard",
      "Set-Cookie": `${DASH_COOKIE}=${val}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`,
    },
  });

const sha256Bytes = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(String(s))));
const sha256Hex = async (s) => [...(await sha256Bytes(s))].map((b) => pad2(b.toString(16))).join("");

/** 常量时间比对（SHA-256 定长摘要），防时序侧信道。 */
async function verifyToken(got, expected) {
  if (!expected || !got) return false;
  const [a, b] = await Promise.all([sha256Bytes(got), sha256Bytes(expected)]);
  if (typeof crypto.subtle.timingSafeEqual === "function") return crypto.subtle.timingSafeEqual(a, b);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

const verifyBearer = (hdr, exp) => Boolean(exp && hdr?.startsWith("Bearer ")) && verifyToken(hdr.slice(7).trim(), exp);

function readCookie(req, name) {
  for (const part of (req.headers.get("Cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i !== -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return "";
}

async function verifyDashAuth(req, env) {
  const exp = String(env.DASHBOARD_TOKEN || "").trim();
  if (!exp) return { ok: false, configured: false };
  const ck = readCookie(req, DASH_COOKIE);
  const ok = (await verifyBearer(req.headers.get("Authorization"), exp)) || (ck && (await verifyToken(ck, await sha256Hex(exp))));
  return { ok: Boolean(ok), configured: true };
}

function mergeServerCfg(cfg, serverId) {
  const s = hasOwn(cfg.servers, serverId) && isObj(cfg.servers[serverId]) ? cfg.servers[serverId] : {};
  return {
    display_name: s.display_name || serverId,
    dashboard_url: s.dashboard_url || "",
    expected_containers: Array.isArray(s.expected_containers) ? s.expected_containers : [],
    expected_services: Array.isArray(s.expected_services) ? s.expected_services : [],
    thresholds: { ...(cfg.defaults || {}), ...(s.thresholds || {}) },
  };
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(sec));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return `${d ? `${d}天` : ""}${d || h ? `${h}小时` : ""}${m}分钟`;
}

function isoWeekKey(utc8Date) {
  const t = new Date(Date.UTC(utc8Date.getUTCFullYear(), utc8Date.getUTCMonth(), utc8Date.getUTCDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return `${t.getUTCFullYear()}-W${pad2(Math.ceil(((t - y0) / 86400000 + 1) / 7))}`;
}

function utc8Parts(nowSec) {
  const d = new Date((nowSec + 28800) * 1000);
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1, day = d.getUTCDate();
  const hour = d.getUTCHours(), minute = d.getUTCMinutes();
  const date = `${y}-${pad2(m)}-${pad2(day)}`;
  const pm = new Date(Date.UTC(y, m - 2, 1));
  return {
    date,
    prevMonth: `${pm.getUTCFullYear()}-${pad2(pm.getUTCMonth() + 1)}`,
    dayOfMonth: day,
    weekday: d.getUTCDay() || 7,
    hour,
    minute,
    dayStartTs: Math.floor(Date.UTC(y, m - 1, day) / 1000) - 28800,
    weekKey: isoWeekKey(d),
    time: `${date} ${pad2(hour)}:${pad2(minute)}:${pad2(d.getUTCSeconds())}`,
    slot: `${date}-${pad2(hour)}`,
  };
}

const isoWeekOfDay = (k) => {
  const [y, m, d] = String(k).split("-").map(Number);
  return Number.isFinite(y + m + d) ? isoWeekKey(new Date(Date.UTC(y, m - 1, d))) : k;
};
const utc8MonthRange = (ym) => {
  const [y, m] = String(ym).split("-").map(Number);
  return [Math.floor(Date.UTC(y, m - 1, 1) / 1000) - 28800, Math.floor(Date.UTC(y, m, 1) / 1000) - 28800];
};

const round1 = (v) => Math.round(v * 10) / 10;
const round2 = (v) => Math.round(v * 100) / 100;

function certLabels(certs) {
  const counts = new Map();
  const split = (p) => {
    const parts = String(p || "").split("/").filter(Boolean);
    const name = parts.length ? parts[parts.length - 1] : String(p || "cert");
    const parent = parts.length >= 2 ? parts[parts.length - 2] : name;
    return [parent, name];
  };
  for (const c of certs) {
    const [parent] = split(c?.path);
    counts.set(parent, (counts.get(parent) || 0) + 1);
  }
  return certs.map((c) => {
    const [parent, name] = split(c?.path);
    return (counts.get(parent) || 0) > 1 ? `${parent}/${name}` : parent;
  });
}

function computeNetworkState(netRaw, bootId, prevNet, nowSec) {
  if (!isObj(netRaw) || numOrNull(netRaw.rx_bytes) === null || numOrNull(netRaw.tx_bytes) === null) {
    return { network: {}, nextNet: isObj(prevNet) ? prevNet : null };
  }
  const iface = String(netRaw.iface || "");
  const rx = Math.round(nonNeg(netRaw.rx_bytes));
  const tx = Math.round(nonNeg(netRaw.tx_bytes));
  const errs = Math.round(nonNeg(netRaw.errs));
  const drops = Math.round(nonNeg(netRaw.drops));
  const { date: dayKey } = utc8Parts(nowSec);
  const monthKey = dayKey.slice(0, 7);

  let nextNet;
  if (!isObj(prevNet) || numOrNull(prevNet.rx_bytes) === null || numOrNull(prevNet.tx_bytes) === null) {
    nextNet = {
      iface, boot_id: bootId, rx_bytes: rx, tx_bytes: tx, errs, drops,
      day: dayKey, month: monthKey, daily_rx: 0, daily_tx: 0, monthly_rx: 0, monthly_tx: 0,
      last_rx_delta: 0, last_tx_delta: 0, last_errs_delta: 0, last_drops_delta: 0,
    };
  } else {
    const sameIf = String(prevNet.iface || "") === iface;
    const pBoot = String(prevNet.boot_id || "");
    const rebooted = sameIf && pBoot && bootId && pBoot !== bootId;
    const sameBoot = sameIf && pBoot === bootId && rx >= nonNeg(prevNet.rx_bytes) && tx >= nonNeg(prevNet.tx_bytes);
    const d = (cur, prev) => (rebooted ? cur : sameBoot ? Math.max(0, cur - Math.round(nonNeg(prev))) : 0);
    const dr = d(rx, prevNet.rx_bytes), dx = d(tx, prevNet.tx_bytes);
    const de = d(errs, prevNet.errs), dd = d(drops, prevNet.drops);
    const sameD = String(prevNet.day || "") === dayKey;
    const sameM = String(prevNet.month || "") === monthKey;
    nextNet = {
      iface, boot_id: bootId, rx_bytes: rx, tx_bytes: tx, errs, drops,
      day: dayKey, month: monthKey,
      daily_rx: (sameD ? Math.round(nonNeg(prevNet.daily_rx)) : 0) + dr,
      daily_tx: (sameD ? Math.round(nonNeg(prevNet.daily_tx)) : 0) + dx,
      monthly_rx: (sameM ? Math.round(nonNeg(prevNet.monthly_rx)) : 0) + dr,
      monthly_tx: (sameM ? Math.round(nonNeg(prevNet.monthly_tx)) : 0) + dx,
      last_rx_delta: dr, last_tx_delta: dx, last_errs_delta: de, last_drops_delta: dd,
    };
  }

  return {
    network: {
      iface, rx_bytes: rx, tx_bytes: tx,
      rx_delta_bytes: nextNet.last_rx_delta, tx_delta_bytes: nextNet.last_tx_delta,
      daily_rx_bytes: nextNet.daily_rx, daily_tx_bytes: nextNet.daily_tx,
      monthly_rx_bytes: nextNet.monthly_rx, monthly_tx_bytes: nextNet.monthly_tx,
      errs_delta: nextNet.last_errs_delta, drops_delta: nextNet.last_drops_delta,
    },
    nextNet: {
      iface: nextNet.iface, boot_id: nextNet.boot_id,
      rx_bytes: nextNet.rx_bytes, tx_bytes: nextNet.tx_bytes,
      errs: nextNet.errs, drops: nextNet.drops,
      day: nextNet.day, month: nextNet.month,
      daily_rx: nextNet.daily_rx, daily_tx: nextNet.daily_tx,
      monthly_rx: nextNet.monthly_rx, monthly_tx: nextNet.monthly_tx,
    },
  };
}

/**
 * 第一版严格契约归一化与集中计算入口（纯函数，无旧版兼容回退）。
 * agent 仅上报原始计数与每秒 samples，所有均值/峰值/差值/单位换算/时区累计/格式化均在此完成。
 */
export function normalizePayload(payload, prevBase = {}, nowSec = Math.floor(Date.now() / 1000)) {
  if (!Array.isArray(payload.samples) || payload.samples.length < 2) {
    return { ok: false, error: "samples must contain at least 2 raw entries" };
  }
  const raw = payload.samples
    .slice(-120)
    .filter((s) => Array.isArray(s) && s.length >= 7 && s.slice(0, 7).every((x) => typeof x === "number" && Number.isFinite(x) && x >= 0));
  if (raw.length < 2) {
    return { ok: false, error: "invalid raw sample entries" };
  }

  const memIn = isObj(payload.memory) ? payload.memory : null;
  const totKb = memIn ? numOrNull(memIn.total_kb) : null;
  const swTotKb = memIn ? Math.max(0, numOrNull(memIn.swap_total_kb) ?? 0) : 0;
  if (totKb === null || totKb <= 0) {
    return { ok: false, error: "memory.total_kb must be a positive number" };
  }

  let cpuS = 0, stlS = 0, iowS = 0, cpuN = 0, iowN = 0;
  let cpuMax = null, stlMax = null, iowMax = null;
  for (let i = 1; i < raw.length; i += 1) {
    const p = raw[i - 1], c = raw[i];
    const dtTot = c[1] - p[1], dtIdl = c[2] - p[2], dtIow = c[3] - p[3], dtStl = c[4] - p[4];
    if (dtTot <= 0 || dtIdl < 0 || dtStl < 0) continue;
    const clamp = (v) => Math.max(0, Math.min(100, (v * 100) / dtTot));
    const cpu = clamp(dtTot - dtIdl), stl = clamp(dtStl);
    cpuS += cpu; stlS += stl; cpuN += 1;
    cpuMax = maxOpt(cpuMax, cpu); stlMax = maxOpt(stlMax, stl);
    if (dtIow >= 0) {
      const iow = clamp(dtIow);
      iowS += iow; iowN += 1; iowMax = maxOpt(iowMax, iow);
    }
  }

  const memPts = raw.slice(1);
  let availS = 0, availMin = null, usedS = 0, usedMax = null, swS = 0, swMax = null;
  for (const s of memPts) {
    const avMb = s[5] / 1024;
    availS += avMb; availMin = minOpt(availMin, avMb);
    const u = Math.max(0, ((totKb - s[5]) * 100) / totKb);
    usedS += u; usedMax = maxOpt(usedMax, u);
    if (swTotKb > 0) {
      const sw = Math.max(0, ((swTotKb - s[6]) * 100) / swTotKb);
      swS += sw; swMax = maxOpt(swMax, sw);
    }
  }
  const memN = memPts.length;
  const memory = {
    total_mb: round1(totKb / 1024),
    avail_mb: round1(availS / memN),
    avail_min_mb: round1(availMin),
    used_pct: round1(usedS / memN),
    used_max_pct: round1(usedMax),
    swap_total_mb: round1(swTotKb / 1024),
    swap_used_pct: swTotKb > 0 ? round1(swS / memN) : 0,
    swap_used_max_pct: swTotKb > 0 ? round1(swMax) : 0,
  };

  let disk = {};
  if (isObj(payload.disk) && numOrNull(payload.disk.total_bytes) !== null) {
    const dIn = payload.disk;
    const total = nonNeg(dIn.total_bytes), free = nonNeg(dIn.free_bytes), avail = nonNeg(dIn.avail_bytes);
    const used = Math.max(0, total - free);
    const fTot = nonNeg(dIn.files_total), fFree = nonNeg(dIn.files_free), fAvail = nonNeg(dIn.files_avail);
    const fUsed = Math.max(0, fTot - fFree), fDen = fUsed + fAvail;
    disk = {
      total_gb: round2(total / GIB),
      avail_gb: round2(avail / GIB),
      used_pct: used + avail > 0 ? round1((used * 100) / (used + avail)) : 0,
      inode_used_pct: fDen > 0 ? round1((fUsed * 100) / fDen) : 0,
      read_only: Boolean(dIn.read_only),
    };
  }

  let fd = {};
  if (isObj(payload.fd) && numOrNull(payload.fd.alloc) !== null && numOrNull(payload.fd.max) !== null) {
    const used = Math.max(0, Math.round(nonNeg(payload.fd.alloc) - nonNeg(payload.fd.free)));
    const max = Math.round(nonNeg(payload.fd.max));
    fd = { used, max, used_pct: max > 0 ? round2((used * 100) / max) : 0 };
  }

  const rawCerts = Array.isArray(payload.certs) ? payload.certs : [];
  const labels = certLabels(rawCerts);
  const certs = rawCerts.map((c, idx) => {
    const exp = numOrNull(c?.expires_at);
    if (c?.ok && exp !== null) {
      return { name: labels[idx], ok: true, days_left: round2((exp - nowSec) / 86400) };
    }
    return { name: labels[idx], ok: false, days_left: null, error: String(c?.error || "unreadable") };
  });

  const topProcs = Array.isArray(payload.top_procs)
    ? payload.top_procs.slice(0, 3)
        .filter((p) => Array.isArray(p) && p.length >= 2 && numOrNull(p[1]) !== null)
        .map(([name, kb]) => `${String(name).slice(0, 20)}:${Math.round(nonNeg(kb) / 1024)}M`)
    : [];

  const bootId = String(payload.boot_id || "").slice(0, 128);
  const { network, nextNet } = computeNetworkState(payload.network, bootId, prevBase?.net, nowSec);

  return {
    ok: true,
    nextNet,
    payload: {
      ...payload,
      cpu_pct: cpuN > 0 ? round1(cpuS / cpuN) : null,
      steal_pct: cpuN > 0 ? round1(stlS / cpuN) : null,
      iowait_pct: iowN > 0 ? round1(iowS / iowN) : null,
      cpu_max_pct: cpuMax !== null ? round1(cpuMax) : null,
      steal_max_pct: stlMax !== null ? round1(stlMax) : null,
      iowait_max_pct: iowMax !== null ? round1(iowMax) : null,
      sample_count: Math.max(cpuN, memN),
      memory,
      disk,
      fd,
      certs,
      top_procs: topProcs,
      network,
    },
  };
}

function compactSnapshot(payload, freeTxGb = 100) {
  const mem = payload.memory || {}, disk = payload.disk || {}, net = payload.network || {};
  const fd = isObj(payload.fd) ? payload.fd : {}, tcp = isObj(payload.tcp) ? payload.tcp : {};
  return {
    cpu_pct: numOrNull(payload.cpu_pct),
    cpu_max_pct: numOrNull(payload.cpu_max_pct),
    steal_pct: numOrNull(payload.steal_pct),
    iowait_pct: numOrNull(payload.iowait_pct),
    sample_count: numOrNull(payload.sample_count),
    load: Array.isArray(payload.load) ? payload.load : [],
    mem_avail_mb: numOrNull(mem.avail_mb),
    mem_avail_min_mb: numOrNull(mem.avail_min_mb),
    mem_total_mb: numOrNull(mem.total_mb),
    mem_used_pct: numOrNull(mem.used_pct),
    swap_used_pct: numOrNull(mem.swap_used_pct),
    swap_used_max_pct: numOrNull(mem.swap_used_max_pct),
    disk_used_pct: numOrNull(disk.used_pct),
    disk_avail_gb: numOrNull(disk.avail_gb),
    disk_total_gb: numOrNull(disk.total_gb),
    inode_used_pct: numOrNull(disk.inode_used_pct),
    disk_read_only: Boolean(disk.read_only),
    fd_used_pct: numOrNull(fd.used_pct),
    tcp_estab: numOrNull(tcp.established),
    tcp_tw: numOrNull(tcp.time_wait),
    tcp_listen: numOrNull(tcp.listen),
    net_errs_delta: nonNeg(net.errs_delta),
    net_drops_delta: nonNeg(net.drops_delta),
    failed_units: Array.isArray(payload.failed_units) ? payload.failed_units.slice(0, 10) : [],
    reboot_required: Boolean(payload.reboot_required),
    probes: Array.isArray(payload.probes)
      ? payload.probes.slice(0, 8).map((p) => (p?.ok ? `${p.target}:ok(${p.latency_ms ?? 0}ms)` : `${p?.target || "?"}:失败`))
      : [],
    top_procs: Array.isArray(payload.top_procs) ? payload.top_procs.slice(0, 3).map(String) : [],
    daily_tx_gb: Number((nonNeg(net.daily_tx_bytes) / GIB).toFixed(3)),
    monthly_tx_gb: Number((nonNeg(net.monthly_tx_bytes) / GIB).toFixed(2)),
    monthly_tx_free_gb: Number(freeTxGb),
    uptime_text: fmtDuration(payload.uptime_sec || 0),
    containers: (payload.docker || []).map((c) => `${c.name}:${c.state}`).slice(0, 12),
    certs: (payload.certs || []).map((c) => (c.ok ? `${c.name}:${c.days_left}天` : `${c.name}:异常`)).slice(0, 8),
  };
}

const queryMetricsGrouped = async (env, sid, since, until, b) =>
  (await env.DB.prepare(
    `SELECT CAST(ts / ? AS INTEGER) * ? AS bucket_ts, ${AGG_COLS}
     FROM metrics WHERE server_id = ? AND ts >= ? AND ts < ? GROUP BY bucket_ts ORDER BY bucket_ts ASC`
  ).bind(b, b, sid, since, until).all()).results || [];

const queryDailySummary = async (env, sid, since, until) =>
  (await env.DB.prepare(
    `SELECT strftime('%Y-%m-%d', ts + 28800, 'unixepoch') AS day_key, ${AGG_COLS}
     FROM metrics WHERE server_id = ? AND ts >= ? AND ts < ? GROUP BY day_key ORDER BY day_key ASC`
  ).bind(sid, since, until).all()).results || [];

function summarizeBuckets(rows, expected) {
  let samples = 0, cpuS = 0, cpuN = 0, memS = 0, memN = 0, tx = 0, rx = 0, alerts = 0, reboots = 0;
  let cpuMax = null, stealMax = null, memMin = null, diskMax = null;
  for (const r of rows) {
    const s = Number(r.samples || 0);
    samples += s;
    if (s > 0 && numOrNull(r.cpu_avg) !== null) { cpuS += r.cpu_avg * s; cpuN += s; }
    if (s > 0 && numOrNull(r.mem_used_avg) !== null) { memS += r.mem_used_avg * s; memN += s; }
    cpuMax = maxOpt(cpuMax, numOrNull(r.cpu_max));
    stealMax = maxOpt(stealMax, numOrNull(r.steal_max));
    memMin = minOpt(memMin, numOrNull(r.mem_avail_min));
    diskMax = maxOpt(diskMax, numOrNull(r.disk_max));
    tx += nonNeg(r.tx_bytes);
    rx += nonNeg(r.rx_bytes);
    alerts += Number(r.alert_count || 0);
    reboots += Number(r.reboot_count || 0);
  }
  const exp = Math.max(1, Number(expected || 1));
  return {
    samples,
    expected_samples: Math.round(expected || 0),
    sla_pct: samples > 0 ? Number(Math.min(100, (samples / exp) * 100).toFixed(2)) : 0,
    cpu_avg: cpuN > 0 ? Number((cpuS / cpuN).toFixed(2)) : null,
    cpu_max: cpuMax,
    steal_max: stealMax,
    mem_avail_min: memMin,
    mem_used_avg: memN > 0 ? Number((memS / memN).toFixed(2)) : null,
    disk_max: diskMax,
    tx_bytes: Math.round(tx),
    tx_gb: Number((tx / GIB).toFixed(2)),
    rx_bytes: Math.round(rx),
    alert_count: alerts,
    reboot_count: reboots,
  };
}

/** 集中阈值规则评估器（纯函数）。 */
export function evaluateMetrics(payload, srvCfg, cfg) {
  const th = srvCfg.thresholds;
  const mh = Math.max(1, Number(cfg.min_hits ?? 2));
  const cd = Number(cfg.cooldown_sec ?? 3600);
  const conds = {};
  const add = (key, severity, title, detail, min_hits = mh, cooldown_sec = cd) => {
    conds[key] = { key, severity, title, detail, min_hits, cooldown_sec };
  };
  const mem = payload.memory || {}, disk = payload.disk || {}, net = payload.network || {};
  const fd = isObj(payload.fd) ? payload.fd : {}, tcp = isObj(payload.tcp) ? payload.tcp : {};
  const num = (v) => typeof v === "number";
  const opt = (k, def) => Number(th[k] ?? def);

  if (num(payload.cpu_pct) && payload.cpu_pct >= opt("cpu_max_pct", 85)) {
    const pk = num(payload.cpu_max_pct) ? `，1s峰值 ${payload.cpu_max_pct}%` : "";
    add("cpu", "warn", "CPU 持续偏高", `当前 ${payload.cpu_pct}%${pk}（阈值 ≥ ${opt("cpu_max_pct", 85)}%，Steal ${payload.steal_pct ?? 0}%）`);
  }
  if (num(payload.steal_pct) && payload.steal_pct >= opt("steal_max_pct", 25))
    add("steal", "warn", "CPU Steal 过高", `Steal ${payload.steal_pct}%（疑似突发积分受限）`);
  if (num(payload.iowait_pct) && opt("iowait_max_pct", 25) > 0 && payload.iowait_pct >= opt("iowait_max_pct", 25))
    add("iowait", "warn", "磁盘 IOwait 过高", `IOwait ${payload.iowait_pct}%（疑似磁盘 I/O 瓶颈或限流）`);

  if (num(mem.avail_mb)) {
    const lo = num(mem.avail_min_mb) ? `，1s最低 ${Math.round(mem.avail_min_mb)} MiB` : "";
    const info = `${Math.round(mem.avail_mb)} / ${Math.round(mem.total_mb || 0)} MiB（已用 ${mem.used_pct}%${lo}）`;
    if (mem.avail_mb <= opt("mem_avail_crit_mb", 80)) add("mem", "crit", "内存严重不足", `可用仅 ${info}`);
    else if (mem.avail_mb <= opt("mem_avail_min_mb", 150)) add("mem", "warn", "可用内存偏低", `可用 ${info}`);
  }
  if (num(mem.swap_used_pct) && (mem.swap_total_mb || 0) > 0 && mem.swap_used_pct >= opt("swap_max_pct", 50))
    add("swap", "warn", "Swap 占用偏高", `Swap 已用 ${mem.swap_used_pct}%`);

  if (disk.read_only === true)
    add("disk_ro", "crit", "根盘变为只读文件系统", "检测到 / 处于 ro 只读挂载状态", 1, cd);
  if (num(disk.used_pct)) {
    const info = `已用 ${disk.used_pct}%（剩余 ${disk.avail_gb} GiB）`;
    if (disk.used_pct >= opt("disk_crit_pct", 92)) add("disk", "crit", "根盘空间告急", info, 1, cd);
    else if (disk.used_pct >= opt("disk_max_pct", 85)) add("disk", "warn", "根盘空间偏紧", info, 1, Math.max(cd, 14400));
  }
  if (num(disk.inode_used_pct)) {
    if (disk.inode_used_pct >= opt("inode_crit_pct", 95)) add("inode", "crit", "根盘 inode 告急", `inode 已用 ${disk.inode_used_pct}%`, 1, cd);
    else if (disk.inode_used_pct >= opt("inode_max_pct", 85)) add("inode", "warn", "根盘 inode 偏紧", `inode 已用 ${disk.inode_used_pct}%`, 1, Math.max(cd, 14400));
  }

  if (num(fd.used_pct) && opt("fd_max_pct", 85) > 0 && fd.used_pct >= opt("fd_max_pct", 85))
    add("fd", "warn", "文件句柄占用偏高", `已用 ${fd.used_pct}%（${fd.used ?? "-"} / ${fd.max ?? "-"}）`);
  if (opt("net_errs_warn", 1) > 0 && nonNeg(net.errs_delta) >= opt("net_errs_warn", 1))
    add("net_errs", "warn", "网卡出现错包", `本周期新增 errs ${net.errs_delta}`);
  if (opt("net_drops_warn", 100) > 0 && nonNeg(net.drops_delta) >= opt("net_drops_warn", 100))
    add("net_drops", "warn", "网卡丢包偏高", `本周期新增 drops ${net.drops_delta}`);
  if (opt("tcp_estab_max", 0) > 0 && num(tcp.established) && tcp.established >= opt("tcp_estab_max", 0))
    add("tcp_estab", "warn", "TCP 已建连接过多", `ESTABLISHED ${tcp.established}`);
  if (opt("tcp_tw_max", 0) > 0 && num(tcp.time_wait) && tcp.time_wait >= opt("tcp_tw_max", 0))
    add("tcp_tw", "warn", "TCP TIME_WAIT 过多", `TIME_WAIT ${tcp.time_wait}`);
  if (Array.isArray(payload.failed_units) && payload.failed_units.length > 0)
    add("failed_units", "warn", "存在失败的 systemd 单元", payload.failed_units.slice(0, 6).join("、"), mh, Math.max(cd, 14400));

  for (const pr of payload.probes || [])
    if (pr?.target && pr.ok === false) add(`probe:${pr.target}`, "crit", `探活失败: ${pr.target}`, pr.error || "连接或响应异常");

  const dMap = new Map((payload.docker || []).map((c) => [c.name, c]));
  for (const cn of srvCfg.expected_containers) {
    const c = dMap.get(cn);
    if (!c) add(`container:${cn}`, "crit", `容器缺失: ${cn}`, `未发现预期容器 ${cn}`);
    else if (c.state !== "running" || c.health === "unhealthy") add(`container:${cn}`, "crit", `容器异常: ${cn}`, `状态 ${c.state}（health: ${c.health}）`);
  }

  const svcMap = isObj(payload.services) ? payload.services : {};
  for (const svc of srvCfg.expected_services) {
    const st = hasOwn(svcMap, svc) ? svcMap[svc] : undefined;
    if (st && st !== "active") add(`service:${svc}`, "crit", `服务异常: ${svc}`, `systemd 状态: ${st}`);
  }

  for (const ct of payload.certs || []) {
    if (!ct.ok) add(`cert:${ct.name}`, "warn", `证书读取失败: ${ct.name}`, ct.error || "不可读", mh, Math.max(cd, 21600));
    else if (num(ct.days_left)) {
      if (ct.days_left <= opt("cert_crit_days", 1.5)) add(`cert:${ct.name}`, "crit", `证书即将过期: ${ct.name}`, `仅剩 ${ct.days_left} 天`, 1, Math.max(cd, 14400));
      else if (ct.days_left <= opt("cert_min_days", 3)) add(`cert:${ct.name}`, "warn", `证书临期提醒: ${ct.name}`, `剩余 ${ct.days_left} 天`, 1, Math.max(cd, 21600));
    }
  }

  const txGb = nonNeg(net.monthly_tx_bytes) / GIB, freeGb = opt("monthly_tx_free_gb", 100);
  if (opt("monthly_tx_crit_gb", 90) > 0 && txGb >= opt("monthly_tx_crit_gb", 90))
    add("traffic_tx", "crit", "月度出站流量逼近免费额", `本月已累计出站 ${txGb.toFixed(2)} / ${freeGb} GiB`, 1, 86400);
  else if (opt("monthly_tx_warn_gb", 75) > 0 && txGb >= opt("monthly_tx_warn_gb", 75))
    add("traffic_tx", "warn", "月度出站流量提醒", `本月已累计出站 ${txGb.toFixed(2)} / ${freeGb} GiB`, 1, 86400);

  return conds;
}

async function rawDispatch(env, clientPayload) {
  if (!env.GH_REPO || !env.GH_PAT) return { ok: false, error: "GH_REPO or GH_PAT secret not configured" };
  const resp = await fetch(`https://api.github.com/repos/${env.GH_REPO}/dispatches`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GH_PAT}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "server-monitor-worker/3.1",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({ event_type: "server_monitor_alert", client_payload: clientPayload }),
  });
  return resp.status >= 200 && resp.status < 300
    ? { ok: true, error: "" }
    : { ok: false, error: `GitHub HTTP ${resp.status}: ${(await resp.text().catch(() => "")).slice(0, 200)}` };
}

const getMeta = async (env, k) => (await env.DB.prepare("SELECT value FROM meta WHERE key = ?").bind(k).first())?.value ?? null;
const setMeta = (env, k, v) =>
  env.DB.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(k, String(v)).run();

async function dispatchGuarded(env, cfg, nowSec, payload) {
  const maxPerDay = Math.max(1, Number(cfg.max_dispatches_per_day ?? 20));
  const { date, time } = utc8Parts(nowSec);
  const saved = safeObj(await getMeta(env, "daily_quota"));
  const q = saved.date === date ? { date, count: Number(saved.count || 0), capped_notified: Boolean(saved.capped_notified) } : { date, count: 0, capped_notified: false };
  if (q.count >= maxPerDay) {
    if (!q.capped_notified) {
      const r = await rawDispatch(env, {
        kind: "quota_capped", severity: "warn", time_utc8: time, max_per_day: maxPerDay,
        server_name: payload.server_name || payload.server_id || "监控系统", dashboard_url: payload.dashboard_url || "",
      });
      if (r.ok) { q.capped_notified = true; await setMeta(env, "daily_quota", JSON.stringify(q)); }
    }
    return { ok: false, capped: true, error: `daily cap ${maxPerDay} reached` };
  }
  const r = await rawDispatch(env, payload);
  if (r.ok) { q.count += 1; await setMeta(env, "daily_quota", JSON.stringify(q)); }
  return { ...r, capped: false };
}

/** 识别主机重启、OOM Kill、容器闪崩三类瞬时事件（尊重 instant_cooldown_sec）。 */
function detectInstantEvents(prevRow, prevBase, prevAlerts, payload, nowSec, instantCd) {
  const alerts = [], keys = [], restartSet = new Set();
  const prevBoot = String(prevBase.boot_id || ""), curBoot = String(payload.boot_id || "");
  const prevOom = numOrNull(prevBase.oom_kill), curOom = numOrNull(payload.oom_kill);
  const prevRestarts = isObj(prevBase.container_restarts) ? prevBase.container_restarts : {};
  const canFire = (k) => !hasOwn(prevAlerts, k) || nowSec - Number(prevAlerts[k]?.last_sent || 0) >= instantCd;
  const push = (k, severity, title, detail) => { alerts.push({ severity, title, detail }); keys.push({ key: k, title }); };

  let hasReboot = false, hasOom = false;
  if (prevRow && prevBoot && curBoot && prevBoot !== curBoot && canFire("instant:reboot")) {
    hasReboot = true;
    push("instant:reboot", "crit", "服务器已重启", `检测到系统重启（当前运行时长 ${fmtDuration(payload.uptime_sec || 0)}）`);
  }
  if (prevRow && prevOom !== null && curOom !== null && (!prevBoot || !curBoot || prevBoot === curBoot) && curOom > prevOom && canFire("instant:oom")) {
    hasOom = true;
    push("instant:oom", "crit", "触发内核 OOM Kill", `oom_kill ${prevOom} → ${curOom}（有进程因内存耗尽被强杀）`);
  }

  const curRestarts = {};
  for (const c of payload.docker || []) {
    if (!c || typeof c.name !== "string" || !c.name) continue;
    const prev = hasOwn(prevRestarts, c.name) ? prevRestarts[c.name] : undefined;
    if (nonNeg(c.restart_count) !== c.restart_count) { if (prev) curRestarts[c.name] = prev; continue; }
    const startedAt = String(c.started_at || "");
    curRestarts[c.name] = { count: c.restart_count, started_at: startedAt };
    const changed = prev && (c.restart_count > Number(prev.count || 0) || (startedAt && prev.started_at && startedAt !== prev.started_at));
    if (changed && canFire(`instant:restart:${c.name}`)) {
      restartSet.add(c.name);
      push(`instant:restart:${c.name}`, "warn", `容器异常重启: ${c.name}`, `RestartCount ${prev.count ?? 0} → ${c.restart_count}，当前状态 ${c.state}`);
    }
  }
  return { alerts, keys, hasReboot, hasOom, restartSet, prevBoot, curBoot, prevOom, curOom, prevRestarts, curRestarts };
}

/** POST /report 核心入口。 */
export async function handleReport(request, env, cfg = defaultConfig, nowSec = Math.floor(Date.now() / 1000)) {
  if (!(await verifyBearer(request.headers.get("Authorization"), env.REPORT_TOKEN)))
    return jsonResp({ ok: false, error: "unauthorized" }, 401);

  const cl = Number(request.headers.get("Content-Length") || 0);
  if (Number.isFinite(cl) && cl > MAX_BODY_BYTES) return jsonResp({ ok: false, error: "payload too large" }, 413);
  const raw = await request.text();
  if (enc.encode(raw).byteLength > MAX_BODY_BYTES) return jsonResp({ ok: false, error: "payload too large" }, 413);
  let payload;
  try { payload = JSON.parse(raw); } catch { return jsonResp({ ok: false, error: "invalid json" }, 400); }
  if (!isObj(payload)) return jsonResp({ ok: false, error: "invalid payload" }, 400);

  const serverId = String(payload.server_id || "").trim();
  if (!SERVER_ID_RE.test(serverId)) return jsonResp({ ok: false, error: "invalid server_id" }, 400);

  const prevRow = await env.DB.prepare("SELECT * FROM servers WHERE server_id = ?").bind(serverId).first();
  if (!prevRow) {
    if (cfg.strict_server_whitelist && !hasOwn(cfg.servers, serverId))
      return jsonResp({ ok: false, error: "server_id not in whitelist" }, 403);
    const cnt = Number((await env.DB.prepare("SELECT COUNT(*) AS cnt FROM servers").first())?.cnt || 0);
    if (cnt >= Math.max(1, Number(cfg.max_servers ?? 10)))
      return jsonResp({ ok: false, error: "max_servers limit reached" }, 403);
  }

  const prevBase = safeObj(prevRow?.baseline_json), prevAlerts = safeObj(prevRow?.alerts_json);
  const norm = normalizePayload(payload, prevBase, nowSec);
  if (!norm.ok) return jsonResp({ ok: false, error: norm.error }, 400);
  const eff = norm.payload;
  const srvCfg = mergeServerCfg(cfg, serverId);
  const { time: timeUtc8 } = utc8Parts(nowSec);
  const instantCd = Math.max(60, Number(cfg.instant_cooldown_sec ?? 1800));
  const snap = compactSnapshot(eff, Number(srvCfg.thresholds.monthly_tx_free_gb ?? 100));
  const inst = detectInstantEvents(prevRow, prevBase, prevAlerts, eff, nowSec, instantCd);

  let nextOfflineSince = 0, nextLastOfflineAlert = 0;
  const prevOfflineSince = Number(prevRow?.offline_since || 0);
  if (prevOfflineSince > 0) {
    const r = await dispatchGuarded(env, cfg, nowSec, {
      kind: "online_recovered", severity: "ok", server_id: serverId, server_name: srvCfg.display_name,
      time_utc8: timeUtc8, offline_duration: fmtDuration(Math.max(0, nowSec - prevOfflineSince)),
      dashboard_url: srvCfg.dashboard_url, snapshot: snap,
    });
    if (!r.ok && !r.capped) { nextOfflineSince = prevOfflineSince; nextLastOfflineAlert = Number(prevRow?.last_offline_alert || 0); }
  }

  const conds = evaluateMetrics(eff, srvCfg, cfg);
  const alertsToSend = [...inst.alerts], nextAlerts = {}, firedPrev = new Map();
  for (const [k, c] of Object.entries(conds)) {
    const prev = hasOwn(prevAlerts, k) ? prevAlerts[k] : undefined;
    const hits = Number(prev?.hits || 0) + 1;
    const wasActive = Number(prev?.active) === 1, lastSent = Number(prev?.last_sent || 0);
    if (hits >= c.min_hits && (!wasActive || nowSec - lastSent >= c.cooldown_sec)) {
      alertsToSend.push({ severity: c.severity, title: c.title, detail: c.detail });
      firedPrev.set(k, { active: wasActive ? 1 : 0, last_sent: lastSent });
      nextAlerts[k] = { hits, active: 1, last_sent: nowSec, title: c.title };
    } else {
      nextAlerts[k] = { hits, active: wasActive ? 1 : 0, last_sent: lastSent, title: c.title };
    }
  }

  const recovered = [], recoveredEntries = [];
  for (const [k, prev] of Object.entries(prevAlerts)) {
    if (k.startsWith("instant:")) {
      if (nowSec - Number(prev?.last_sent || 0) < instantCd) nextAlerts[k] = prev;
    } else if (!hasOwn(conds, k) && Number(prev?.active) === 1) {
      recovered.push({ title: prev.title || k });
      recoveredEntries.push([k, prev]);
    }
  }

  let dispatchRes = { ok: true, capped: false };
  if (alertsToSend.length > 0) {
    dispatchRes = await dispatchGuarded(env, cfg, nowSec, {
      kind: "alert", severity: alertsToSend.some((a) => a.severity === "crit") ? "crit" : "warn",
      server_id: serverId, server_name: srvCfg.display_name, time_utc8: timeUtc8,
      dashboard_url: srvCfg.dashboard_url, items: alertsToSend, snapshot: snap,
    });
  }
  if (!dispatchRes.ok) {
    for (const [k, old] of firedPrev) nextAlerts[k] = { ...nextAlerts[k], ...old };
  } else {
    for (const iu of inst.keys) nextAlerts[iu.key] = { hits: 1, active: 0, last_sent: nowSec, title: iu.title };
  }

  if (recovered.length > 0) {
    const rr = await dispatchGuarded(env, cfg, nowSec, {
      kind: "recovered", severity: "ok", server_id: serverId, server_name: srvCfg.display_name,
      time_utc8: timeUtc8, dashboard_url: srvCfg.dashboard_url, items: recovered, snapshot: snap,
    });
    if (!rr.ok && !rr.capped) for (const [k, prev] of recoveredEntries) nextAlerts[k] = prev;
  }

  const hold = !dispatchRes.ok && !dispatchRes.capped;
  const nextRestarts = { ...inst.curRestarts };
  if (hold) for (const cn of inst.restartSet) if (hasOwn(inst.prevRestarts, cn)) nextRestarts[cn] = inst.prevRestarts[cn];
  const nextBase = {
    boot_id: hold && inst.hasReboot ? inst.prevBoot : inst.curBoot,
    oom_kill: hold && (inst.hasOom || inst.hasReboot) ? inst.prevOom : (inst.curOom ?? inst.prevOom),
    container_restarts: nextRestarts,
    ...(norm.nextNet ? { net: norm.nextNet } : {}),
  };

  const mem = eff.memory || {}, disk = eff.disk || {}, net = eff.network || {};
  const settled = dispatchRes.ok || dispatchRes.capped;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO servers (server_id, last_seen, offline_since, last_offline_alert, baseline_json, alerts_json, last_snapshot_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(server_id) DO UPDATE SET last_seen = excluded.last_seen, offline_since = excluded.offline_since,
         last_offline_alert = excluded.last_offline_alert, baseline_json = excluded.baseline_json,
         alerts_json = excluded.alerts_json, last_snapshot_json = excluded.last_snapshot_json`
    ).bind(serverId, nowSec, nextOfflineSince, nextLastOfflineAlert, JSON.stringify(nextBase), JSON.stringify(nextAlerts), JSON.stringify(snap)),
    env.DB.prepare(
      `INSERT INTO metrics (server_id, ts, cpu_pct, steal_pct, mem_avail_mb, mem_used_pct, disk_used_pct, tx_bytes, rx_bytes, alert_count, reboot_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(server_id, ts) DO UPDATE SET cpu_pct = excluded.cpu_pct, steal_pct = excluded.steal_pct,
         mem_avail_mb = excluded.mem_avail_mb, mem_used_pct = excluded.mem_used_pct, disk_used_pct = excluded.disk_used_pct,
         tx_bytes = excluded.tx_bytes, rx_bytes = excluded.rx_bytes, alert_count = excluded.alert_count, reboot_count = excluded.reboot_count`
    ).bind(
      serverId, nowSec, numOrNull(eff.cpu_pct), numOrNull(eff.steal_pct),
      numOrNull(mem.avail_mb), numOrNull(mem.used_pct), numOrNull(disk.used_pct),
      Math.round(nonNeg(net.tx_delta_bytes)), Math.round(nonNeg(net.rx_delta_bytes)),
      alertsToSend.length > 0 && settled ? 1 : 0, inst.hasReboot && settled ? 1 : 0
    ),
  ]);

  return jsonResp({ ok: true, server_id: serverId, alerts_triggered: alertsToSend.length, capped: Boolean(dispatchRes.capped) });
}

async function sendPeriodDigest(env, cfg, nowSec, rows, metaKey, slotVal, kind, startTs, endTs, expectedMin, periodLabel, sliceIdx) {
  if ((await getMeta(env, metaKey)) === slotVal) return;
  const servers = [];
  for (const row of rows) {
    const sc = mergeServerCfg(cfg, row.server_id);
    const dailyRows = await queryDailySummary(env, row.server_id, startTs, endTs);
    servers.push({
      server_id: row.server_id,
      server_name: sc.display_name,
      dashboard_url: sc.dashboard_url,
      monthly_tx_free_gb: Number(sc.thresholds.monthly_tx_free_gb ?? 100),
      summary: summarizeBuckets(dailyRows, expectedMin),
      days: dailyRows.map((d) => ({ label: String(d.day_key).slice(sliceIdx), cpu_avg: numOrNull(d.cpu_avg), tx_gb: Number((nonNeg(d.tx_bytes) / GIB).toFixed(3)) })),
    });
  }
  const r = await dispatchGuarded(env, cfg, nowSec, { kind, severity: "ok", time_utc8: utc8Parts(nowSec).time, period_label: periodLabel, servers });
  if (r.ok) await setMeta(env, metaKey, slotVal);
}

/** 定时任务入口（每 2 分钟 Cron）：失联检测 + 每日过期清理 + 日/周/月报。 */
export async function handleScheduled(env, cfg = defaultConfig, nowSec = Math.floor(Date.now() / 1000)) {
  const rows = (await env.DB.prepare("SELECT * FROM servers").all()).results || [];
  const timeout = Math.max(90, Number(cfg.offline_timeout_sec ?? 180));
  const remind = Number(cfg.offline_remind_sec ?? 21600);
  const { date: today, hour, minute, weekday, dayOfMonth, dayStartTs, prevMonth, weekKey, time, slot } = utc8Parts(nowSec);

  for (const row of rows) {
    const elapsed = nowSec - Number(row.last_seen || 0);
    const since = Number(row.offline_since || 0);
    if (elapsed < timeout || (since > 0 && !(remind > 0 && nowSec - Number(row.last_offline_alert || 0) >= remind))) continue;
    const sc = mergeServerCfg(cfg, row.server_id);
    const r = await dispatchGuarded(env, cfg, nowSec, {
      kind: "offline", severity: "crit", server_id: row.server_id, server_name: sc.display_name, time_utc8: time,
      offline_duration: fmtDuration(elapsed), last_seen_utc8: utc8Parts(Number(row.last_seen || nowSec)).time,
      dashboard_url: sc.dashboard_url, snapshot: safeObj(row.last_snapshot_json),
    });
    if (r.ok) {
      await env.DB.prepare("UPDATE servers SET offline_since = ?, last_offline_alert = ? WHERE server_id = ?")
        .bind(since > 0 ? since : Math.max(1, Number(row.last_seen || nowSec)), nowSec, row.server_id).run();
    }
  }

  if ((await getMeta(env, "last_cleanup_date")) !== today) {
    const cutoff = nowSec - Math.max(7, Number(cfg.retention_days ?? 35)) * 86400;
    for (const row of rows) await env.DB.prepare("DELETE FROM metrics WHERE server_id = ? AND ts < ?").bind(row.server_id, cutoff).run();
    await setMeta(env, "last_cleanup_date", today);
  }
  if (!rows.length) return;

  if (Number.isInteger(cfg.daily_digest_hour_utc8) && hour === cfg.daily_digest_hour_utc8 && (await getMeta(env, "last_digest_slot")) !== slot) {
    const servers = [];
    for (const row of rows) {
      const sc = mergeServerCfg(cfg, row.server_id);
      const dailyRows = await queryDailySummary(env, row.server_id, dayStartTs, dayStartTs + 86400);
      servers.push({
        server_id: row.server_id, server_name: sc.display_name, offline: Number(row.offline_since || 0) > 0,
        last_seen_utc8: utc8Parts(Number(row.last_seen || nowSec)).time, dashboard_url: sc.dashboard_url,
        snapshot: safeObj(row.last_snapshot_json), today: summarizeBuckets(dailyRows, Math.max(1, hour * 60 + minute)),
      });
    }
    const r = await dispatchGuarded(env, cfg, nowSec, { kind: "digest", severity: servers.some((s) => s.offline) ? "crit" : "ok", time_utc8: time, servers });
    if (r.ok) await setMeta(env, "last_digest_slot", slot);
  }

  if (Number.isInteger(cfg.weekly_digest_day_utc8) && Number.isInteger(cfg.weekly_digest_hour_utc8) && weekday === cfg.weekly_digest_day_utc8 && hour === cfg.weekly_digest_hour_utc8) {
    const sTs = dayStartTs - 7 * 86400;
    await sendPeriodDigest(env, cfg, nowSec, rows, "last_weekly_slot", weekKey, "weekly_digest", sTs, dayStartTs, 7 * 1440, `${utc8Parts(sTs).date} ~ ${utc8Parts(dayStartTs - 86400).date}`, 5);
  }
  if (Number.isInteger(cfg.monthly_digest_hour_utc8) && dayOfMonth === 1 && hour === cfg.monthly_digest_hour_utc8) {
    const [ms, me] = utc8MonthRange(prevMonth);
    await sendPeriodDigest(env, cfg, nowSec, rows, "last_monthly_slot", prevMonth, "monthly_digest", ms, me, Math.round((me - ms) / 86400) * 1440, prevMonth, 8);
  }
}

export async function handleDashboard(request, env) {
  const exp = String(env.DASHBOARD_TOKEN || "").trim();
  if (!exp) return htmlResp(renderLoginHTML("尚未在 Cloudflare Worker Secrets 中配置 DASHBOARD_TOKEN。"), 503);
  const qTok = new URL(request.url).searchParams.get("token");
  if (qTok) return (await verifyToken(qTok.trim(), exp)) ? cookieRedirect(await sha256Hex(exp), 2592000) : htmlResp(renderLoginHTML("访问口令错误，请重试。"), 401);
  return (await verifyDashAuth(request, env)).ok ? htmlResp(renderDashboardHTML(), 200) : htmlResp(renderLoginHTML(), 200);
}

export async function handleDashboardLogin(request, env) {
  const exp = String(env.DASHBOARD_TOKEN || "").trim();
  if (!exp) return htmlResp(renderLoginHTML("尚未配置 DASHBOARD_TOKEN。"), 503);
  const tok = String((await request.formData().catch(() => null))?.get("token") || "").trim();
  return (await verifyToken(tok, exp)) ? cookieRedirect(await sha256Hex(exp), 2592000) : htmlResp(renderLoginHTML("访问口令错误，请重试。"), 401);
}

export const handleDashboardLogout = () => cookieRedirect("", 0);

export async function handleApiOverview(request, env, cfg = defaultConfig, nowSec = Math.floor(Date.now() / 1000)) {
  const auth = await verifyDashAuth(request, env);
  if (!auth.configured) return jsonResp({ ok: false, error: "dashboard not configured" }, 503);
  if (!auth.ok) return jsonResp({ ok: false, error: "unauthorized" }, 401);
  const p = utc8Parts(nowSec), elapsed = Math.max(1, p.hour * 60 + p.minute);
  const rows = (await env.DB.prepare("SELECT * FROM servers").all()).results || [];
  const servers = [];
  for (const row of rows) {
    const today = summarizeBuckets(await queryDailySummary(env, row.server_id, p.dayStartTs, p.dayStartTs + 86400), elapsed);
    servers.push({
      server_id: row.server_id, display_name: mergeServerCfg(cfg, row.server_id).display_name,
      offline: Number(row.offline_since || 0) > 0, last_seen: Number(row.last_seen || 0),
      last_seen_utc8: utc8Parts(Number(row.last_seen || 0)).time, today_sla_pct: today.sla_pct,
      snapshot: safeObj(row.last_snapshot_json),
    });
  }
  return jsonResp({ ok: true, time_utc8: p.time, servers });
}

export async function handleApiMetrics(request, env, cfg = defaultConfig, nowSec = Math.floor(Date.now() / 1000)) {
  const auth = await verifyDashAuth(request, env);
  if (!auth.configured) return jsonResp({ ok: false, error: "dashboard not configured" }, 503);
  if (!auth.ok) return jsonResp({ ok: false, error: "unauthorized" }, 401);

  const url = new URL(request.url);
  const sid = String(url.searchParams.get("server") || "").trim();
  const range = String(url.searchParams.get("range") || "24h").trim();
  if (!SERVER_ID_RE.test(sid)) return jsonResp({ ok: false, error: "invalid server" }, 400);
  if (!(await env.DB.prepare("SELECT server_id FROM servers WHERE server_id = ?").bind(sid).first()))
    return jsonResp({ ok: false, error: "server not found" }, 404);

  if (hasOwn(RANGE_SPEC, range)) {
    const [winSec, bucketSec] = RANGE_SPEC[range];
    const rows = await queryMetricsGrouped(env, sid, nowSec - winSec, nowSec + 1, bucketSec);
    const pts = rows.map((r) => {
      const p = utc8Parts(Number(r.bucket_ts));
      return {
        label: range === "7d" || range === "30d" ? `${p.date.slice(5)} ${pad2(p.hour)}h` : p.time.slice(11, 16),
        full_label: p.time.slice(0, 16), samples: Number(r.samples || 0),
        cpu_avg: r.cpu_avg, cpu_max: r.cpu_max, steal_max: r.steal_max,
        mem_avail_min: r.mem_avail_min, mem_used_avg: r.mem_used_avg, disk_max: r.disk_max,
        tx_bytes: Number(r.tx_bytes || 0), rx_bytes: Number(r.rx_bytes || 0),
        tx_mb: Number((nonNeg(r.tx_bytes) / MIB).toFixed(2)),
        alert_count: Number(r.alert_count || 0), reboot_count: Number(r.reboot_count || 0),
      };
    });
    return jsonResp({ ok: true, server_id: sid, range, points: pts, summary: summarizeBuckets(rows, winSec / 60) });
  }

  if (range === "weekly" || range === "monthly") {
    const parts = utc8Parts(nowSec), elapsed = Math.max(1, parts.hour * 60 + parts.minute);
    const dailyRows = await queryDailySummary(env, sid, nowSec - Math.max(7, Number(cfg.retention_days ?? 35)) * 86400, nowSec + 1);
    const groups = new Map();
    for (const d of dailyRows) {
      const k = range === "weekly" ? isoWeekOfDay(d.day_key) : String(d.day_key).slice(0, 7);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(d);
    }
    const pts = [...groups.keys()].sort().map((k) => {
      const list = groups.get(k);
      const exp = list.reduce((a, d) => a + (d.day_key === parts.date ? elapsed : 1440), 0);
      return { label: range === "weekly" ? k.slice(5) : k.slice(2), full_label: k, ...summarizeBuckets(list, exp) };
    });
    return jsonResp({ ok: true, server_id: sid, range, points: pts, summary: summarizeBuckets(dailyRows, pts.reduce((a, p) => a + p.expected_samples, 0)) });
  }
  return jsonResp({ ok: false, error: "invalid range" }, 400);
}

export default {
  fetch(request, env) {
    const { pathname: p } = new URL(request.url), m = request.method;
    if (m === "GET" && p === "/health") return jsonResp({ ok: true });
    if (m === "POST" && p === "/report") return handleReport(request, env, defaultConfig);
    if (m === "GET" && (p === "/dashboard" || p === "/dashboard/")) return handleDashboard(request, env);
    if (m === "POST" && p === "/dashboard/login") return handleDashboardLogin(request, env);
    if (m === "POST" && p === "/dashboard/logout") return handleDashboardLogout();
    if (m === "GET" && p === "/api/overview") return handleApiOverview(request, env, defaultConfig);
    if (m === "GET" && p === "/api/metrics") return handleApiMetrics(request, env, defaultConfig);
    return jsonResp({ ok: false, error: "not found" }, 404);
  },
  scheduled(_controller, env, ctx) {
    ctx.waitUntil(handleScheduled(env, defaultConfig));
  },
};
