/**
 * Cloudflare Worker 全链路单元测试套件（Node.js 22/24 内置 assert，零外部依赖）。
 *
 * 对应极简 3 表结构：servers / metrics / meta
 * 验证范围：
 *   - 鉴权、载荷校验、原型链白名单拦截、UTF-8 字节大小校验、服务器数上限
 *   - 健康周期固定 2 次 D1 写（1 次 servers + 1 次 metrics）
 *   - 持续告警防抖/冷却/恢复、瞬时重启/容器闪崩限流、上游 500 重试不丢状态
 *   - 失联检测与恢复、每日一次过期清理（35 天）、日报/周报/月报去重与触发
 *   - 每日发件硬上限熔断
 *   - 看板鉴权（fail closed / ?token= 换 Cookie / Bearer）、/api/overview 与 /api/metrics（1h/6h/24h/7d/30d/weekly/monthly）
 */

import assert from "node:assert/strict";
import {
  aggregateSamples,
  handleApiMetrics,
  handleApiOverview,
  handleDashboard,
  handleReport,
  handleScheduled,
} from "../worker/src/index.js";

const GIB = 1024 ** 3;

function utc8DateKey(ts) {
  const d = new Date((ts + 28800) * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function aggregateRows(rows, keyFn, keyName) {
  const groups = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  return [...groups.keys()]
    .sort((a, b) => (typeof a === "number" ? a - b : String(a).localeCompare(String(b))))
    .map((k) => {
      const list = groups.get(k);
      const cpus = list.map((x) => x.cpu_pct).filter((x) => typeof x === "number");
      const steals = list.map((x) => x.steal_pct).filter((x) => typeof x === "number");
      const memAvails = list.map((x) => x.mem_avail_mb).filter((x) => typeof x === "number");
      const memUseds = list.map((x) => x.mem_used_pct).filter((x) => typeof x === "number");
      const disks = list.map((x) => x.disk_used_pct).filter((x) => typeof x === "number");
      return {
        [keyName]: k,
        samples: list.length,
        cpu_avg: cpus.length ? Number((cpus.reduce((a, b) => a + b, 0) / cpus.length).toFixed(2)) : null,
        cpu_max: cpus.length ? Math.max(...cpus) : null,
        steal_max: steals.length ? Math.max(...steals) : null,
        mem_avail_min: memAvails.length ? Math.min(...memAvails) : null,
        mem_used_avg: memUseds.length ? Number((memUseds.reduce((a, b) => a + b, 0) / memUseds.length).toFixed(2)) : null,
        disk_max: disks.length ? Math.max(...disks) : null,
        tx_bytes: list.reduce((a, x) => a + Number(x.tx_bytes || 0), 0),
        rx_bytes: list.reduce((a, x) => a + Number(x.rx_bytes || 0), 0),
        alert_count: list.reduce((a, x) => a + Number(x.alert_count || 0), 0),
        reboot_count: list.reduce((a, x) => a + Number(x.reboot_count || 0), 0),
      };
    });
}

/** 内存版 MockD1，对应极简 3 表 schema.sql（servers / metrics / meta）。 */
class MockD1 {
  constructor() {
    this.servers = new Map();
    this.metrics = new Map(); // `${server_id}|${ts}` -> row
    this.meta = new Map();
    this.writes = 0;
  }

  prepare(sql) {
    const db = this;
    const norm = sql.replace(/\s+/g, " ").trim();
    return {
      bind(...args) {
        return {
          async first() {
            if (norm.startsWith("SELECT * FROM servers WHERE server_id = ?")) {
              return db.servers.get(args[0]) || null;
            }
            if (norm.startsWith("SELECT server_id FROM servers WHERE server_id = ?")) {
              const r = db.servers.get(args[0]);
              return r ? { server_id: r.server_id } : null;
            }
            if (norm.startsWith("SELECT COUNT(*) AS cnt FROM servers")) {
              return { cnt: db.servers.size };
            }
            if (norm.startsWith("SELECT value FROM meta WHERE key = ?")) {
              const v = db.meta.get(args[0]);
              return v === undefined ? null : { value: v };
            }
            throw new Error("Unhandled first(): " + norm);
          },
          async all() {
            if (norm.startsWith("SELECT * FROM servers")) {
              return { results: [...db.servers.values()] };
            }
            if (norm.includes("FROM metrics") && norm.includes("GROUP BY bucket_ts")) {
              const [bucketSec, , serverId, sinceTs, untilTs] = args;
              const rows = [...db.metrics.values()].filter(
                (r) => r.server_id === serverId && r.ts >= sinceTs && r.ts < untilTs
              );
              return { results: aggregateRows(rows, (r) => Math.floor(r.ts / bucketSec) * bucketSec, "bucket_ts") };
            }
            if (norm.includes("FROM metrics") && norm.includes("GROUP BY day_key")) {
              const [serverId, sinceTs, untilTs] = args;
              const rows = [...db.metrics.values()].filter(
                (r) => r.server_id === serverId && r.ts >= sinceTs && r.ts < untilTs
              );
              return { results: aggregateRows(rows, (r) => utc8DateKey(r.ts), "day_key") };
            }
            throw new Error("Unhandled all(): " + norm);
          },
          async run() {
            db.writes += 1;
            if (norm.startsWith("INSERT INTO servers")) {
              const [
                server_id, last_seen, offline_since, last_offline_alert,
                baseline_json, alerts_json, last_snapshot_json,
              ] = args;
              db.servers.set(server_id, {
                server_id, last_seen, offline_since, last_offline_alert,
                baseline_json, alerts_json, last_snapshot_json,
              });
              return { success: true };
            }
            if (norm.startsWith("UPDATE servers SET offline_since = ?, last_offline_alert = ? WHERE server_id = ?")) {
              const [offline_since, last_offline_alert, server_id] = args;
              const row = db.servers.get(server_id);
              if (row) {
                row.offline_since = offline_since;
                row.last_offline_alert = last_offline_alert;
              }
              return { success: true };
            }
            if (norm.startsWith("INSERT INTO metrics")) {
              const [
                server_id, ts, cpu_pct, steal_pct, mem_avail_mb, mem_used_pct,
                disk_used_pct, tx_bytes, rx_bytes, alert_count, reboot_count,
              ] = args;
              db.metrics.set(`${server_id}|${ts}`, {
                server_id, ts, cpu_pct, steal_pct, mem_avail_mb, mem_used_pct,
                disk_used_pct, tx_bytes, rx_bytes, alert_count, reboot_count,
              });
              return { success: true };
            }
            if (norm.startsWith("DELETE FROM metrics WHERE server_id = ? AND ts < ?")) {
              const [sid, cutoff] = args;
              for (const [k, v] of db.metrics.entries()) {
                if (v.server_id === sid && v.ts < cutoff) db.metrics.delete(k);
              }
              return { success: true };
            }
            if (norm.startsWith("INSERT INTO meta (key, value) VALUES (?, ?)")) {
              db.meta.set(args[0], args[1]);
              return { success: true };
            }
            throw new Error("Unhandled run(): " + norm);
          },
        };
      },
      async all() { return this.bind().all(); },
      async first() { return this.bind().first(); },
    };
  }
}

const TEST_CFG = {
  offline_timeout_sec: 180,
  offline_remind_sec: 21600,
  cooldown_sec: 3600,
  instant_cooldown_sec: 1800,
  min_hits: 2,
  max_dispatches_per_day: 20,
  max_servers: 2,
  strict_server_whitelist: false,
  daily_digest_hour_utc8: 21,
  weekly_digest_day_utc8: 1,
  weekly_digest_hour_utc8: 9,
  monthly_digest_hour_utc8: 9,
  retention_days: 35,
  defaults: {
    cpu_max_pct: 85,
    steal_max_pct: 25,
    mem_avail_min_mb: 150,
    mem_avail_crit_mb: 80,
    swap_max_pct: 50,
    disk_max_pct: 85,
    disk_crit_pct: 92,
    cert_min_days: 3,
    cert_crit_days: 1.5,
    monthly_tx_free_gb: 100,
    monthly_tx_warn_gb: 75,
    monthly_tx_crit_gb: 90,
  },
  servers: {
    "srv-1": {
      display_name: "示例节点",
      expected_containers: ["app-a", "app-b"],
      expected_services: ["nginx"],
      dashboard_url: "https://worker.example/dashboard",
    },
  },
};

function makePayload(overrides = {}) {
  return {
    server_id: "srv-1",
    boot_id: "boot-1",
    uptime_sec: 3600,
    cpu_pct: 12.5,
    steal_pct: 0.5,
    load: [0.1, 0.1, 0.1],
    memory: { total_mb: 909, avail_mb: 420, used_pct: 53.8, swap_total_mb: 1536, swap_used_pct: 5.0 },
    disk: { total_gb: 6.7, avail_gb: 2.3, used_pct: 66.0 },
    network: {
      iface: "ens5",
      rx_bytes: 1000,
      tx_bytes: 1000,
      rx_delta_bytes: 100,
      tx_delta_bytes: 200,
      daily_rx_bytes: 1000,
      daily_tx_bytes: 2000,
      monthly_rx_bytes: 5000,
      monthly_tx_bytes: 10000,
    },
    docker: [
      { name: "app-a", state: "running", health: "none", restart_count: 0, started_at: "2026-12-28T00:00:00Z" },
      { name: "app-b", state: "running", health: "none", restart_count: 0, started_at: "2026-12-28T00:00:00Z" },
    ],
    services: { nginx: "active" },
    certs: [{ name: "example.com", ok: true, days_left: 5.8 }],
    ...overrides,
  };
}

function makeReq(body, token = "secret-tok") {
  return new Request("https://worker.example/report", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function runTests() {
  const dispatches = [];
  let ghStatus = 204;
  globalThis.fetch = async (url, init) => {
    dispatches.push({ url, body: JSON.parse(init.body) });
    return new Response(ghStatus === 204 ? null : "err", { status: ghStatus });
  };

  const db = new MockD1();
  const env = {
    DB: db,
    REPORT_TOKEN: "secret-tok",
    DASHBOARD_TOKEN: "dash-tok",
    GH_REPO: "me/server-monitor",
    GH_PAT: "pat-123",
  };
  let t = Math.floor(Date.UTC(2026, 11, 28, 2, 0, 0) / 1000); // 2026-12-28 10:00 UTC+8

  // 1. 鉴权与非法 ID
  assert.equal((await handleReport(makeReq(makePayload(), "bad"), env, TEST_CFG, t)).status, 401);
  assert.equal(db.writes, 0);
  assert.equal((await handleReport(makeReq(makePayload({ server_id: "bad id!!" })), env, TEST_CFG, t)).status, 400);

  // 2. 健康周期固定 2 次 D1 写（1 次 servers + 1 次 metrics）
  const w0 = db.writes;
  assert.equal((await handleReport(makeReq(makePayload({ cpu_pct: 10 })), env, TEST_CFG, t)).status, 200);
  assert.equal(db.writes - w0, 2, "healthy tick must do exactly 2 D1 writes (servers + metrics)");
  assert.equal(db.metrics.size, 1);
  assert.equal(db.servers.get("srv-1").alerts_json, "{}");

  // 3. 多分钟样本入同一张 metrics 表，按 1m / 5m / 1h SQL GROUP BY 聚合准确
  await handleReport(makeReq(makePayload({ cpu_pct: 20 })), env, TEST_CFG, t + 60);
  await handleReport(makeReq(makePayload({ cpu_pct: 30 })), env, TEST_CFG, t + 300);

  const mr5 = await (await handleApiMetrics(new Request("https://worker.example/api/metrics?server=srv-1&range=6h", {
    headers: { Authorization: "Bearer dash-tok" },
  }), env, TEST_CFG, t + 360)).json();
  assert.equal(mr5.points.length, 2, "two 5m buckets expected");
  assert.equal(mr5.points[0].samples, 2);
  assert.equal(mr5.points[0].cpu_avg, 15);
  assert.equal(mr5.points[0].tx_bytes, 400);
  assert.equal(mr5.summary.cpu_avg, 20); // (10+20+30)/3

  // 4. CPU 飙高防抖 → 告警（记录 alert_count=1）→ 冷却 → 恢复
  t += 600;
  await handleReport(makeReq(makePayload({ cpu_pct: 92 })), env, TEST_CFG, t);
  assert.equal(dispatches.length, 0);
  await handleReport(makeReq(makePayload({ cpu_pct: 96 })), env, TEST_CFG, t + 60);
  assert.equal(dispatches.length, 1);
  assert.equal(db.metrics.get(`srv-1|${t + 60}`).alert_count, 1);
  await handleReport(makeReq(makePayload({ cpu_pct: 97 })), env, TEST_CFG, t + 120);
  assert.equal(dispatches.length, 1);
  await handleReport(makeReq(makePayload({ cpu_pct: 15 })), env, TEST_CFG, t + 180);
  assert.equal(dispatches.length, 2);
  assert.equal(dispatches[1].body.client_payload.kind, "recovered");
  assert.equal(db.servers.get("srv-1").alerts_json, "{}");

  // 5. 月度出站流量直接读取 agent 上报的 monthly_tx_bytes
  await handleReport(
    makeReq(
      makePayload({
        network: {
          iface: "ens5", rx_bytes: 0, tx_bytes: 0,
          rx_delta_bytes: 0, tx_delta_bytes: 500,
          daily_rx_bytes: 0, daily_tx_bytes: 500,
          monthly_rx_bytes: 0, monthly_tx_bytes: 80 * GIB,
        },
      })
    ),
    env,
    TEST_CFG,
    t + 240
  );
  assert.equal(dispatches.length, 3);
  assert.equal(dispatches[2].body.client_payload.items[0].title, "月度出站流量提醒");

  // 6. GitHub 500 故障时保留 offline_since / boot_id / container_restarts 基线并下周期重试
  const retryDb = new MockD1();
  const retryEnv = { ...env, DB: retryDb };
  const rt0 = Math.floor(Date.UTC(2026, 11, 29, 4, 0, 0) / 1000);
  await handleReport(makeReq(makePayload({ boot_id: "b1" })), retryEnv, TEST_CFG, rt0);
  ghStatus = 204;
  await handleScheduled(retryEnv, TEST_CFG, rt0 + 200);
  assert.ok(retryDb.servers.get("srv-1").offline_since > 0);

  ghStatus = 500;
  await handleReport(
    makeReq(makePayload({
      boot_id: "b2",
      docker: [
        { name: "app-a", state: "running", health: "none", restart_count: 2, started_at: "2026-12-29T04:05:00Z" },
        { name: "app-b", state: "running", health: "none", restart_count: null, started_at: "" },
      ],
    })),
    retryEnv,
    TEST_CFG,
    rt0 + 260
  );
  assert.ok(retryDb.servers.get("srv-1").offline_since > 0);
  let base = JSON.parse(retryDb.servers.get("srv-1").baseline_json);
  assert.equal(base.boot_id, "b1");
  assert.equal(base.container_restarts["app-a"].count, 0);
  assert.equal(base.container_restarts["app-b"].count, 0);

  const dBefore = dispatches.length;
  ghStatus = 204;
  await handleReport(
    makeReq(makePayload({
      boot_id: "b2",
      docker: [
        { name: "app-a", state: "running", health: "none", restart_count: 2, started_at: "2026-12-29T04:05:00Z" },
        { name: "app-b", state: "running", health: "none", restart_count: 0, started_at: "2026-12-28T00:00:00Z" },
      ],
    })),
    retryEnv,
    TEST_CFG,
    rt0 + 320
  );
  assert.equal(retryDb.servers.get("srv-1").offline_since, 0);
  base = JSON.parse(retryDb.servers.get("srv-1").baseline_json);
  assert.equal(base.boot_id, "b2");
  assert.equal(base.container_restarts["app-a"].count, 2);
  assert.equal(retryDb.metrics.get(`srv-1|${rt0 + 320}`).reboot_count, 1);
  assert.ok(dispatches.slice(dBefore).some((x) => x.body.client_payload.kind === "online_recovered"));

  // 7. 原型链拦截 / 大小校验 / max_servers
  const wlDb = new MockD1();
  const wlEnv = { ...env, DB: wlDb };
  for (const protoId of ["constructor", "toString", "valueOf"]) {
    assert.equal((await handleReport(makeReq(makePayload({ server_id: protoId })), wlEnv, { ...TEST_CFG, max_servers: 10, strict_server_whitelist: true }, rt0)).status, 403);
  }
  assert.equal(wlDb.writes, 0);
  assert.equal((await handleReport(new Request("https://worker.example/report", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer secret-tok", "Content-Length": "40000" },
    body: "{}",
  }), wlEnv, TEST_CFG, rt0)).status, 413);
  assert.equal((await handleReport(new Request("https://worker.example/report", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer secret-tok" },
    body: JSON.stringify(makePayload({ pad: "中".repeat(12000) })),
  }), wlEnv, TEST_CFG, rt0)).status, 413);
  assert.equal((await handleReport(new Request("https://worker.example/report", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer secret-tok" },
    body: "null",
  }), wlEnv, TEST_CFG, rt0)).status, 400);

  await handleReport(makeReq(makePayload({ server_id: "srv-2" })), env, TEST_CFG, t + 300);
  const wCap = db.writes;
  assert.equal((await handleReport(makeReq(makePayload({ server_id: "srv-3" })), env, TEST_CFG, t + 300)).status, 403);
  assert.equal(db.writes, wCap);

  // 8. 过期清理（35 天）+ 周报（周一 09:00）+ 月报（1 号 09:00）+ 日报（21:00）
  const oldTs = Math.floor(Date.UTC(2026, 10, 1, 0, 0, 0) / 1000); // > 35 天前
  const prevWeekTs = Math.floor(Date.UTC(2026, 11, 27, 2, 0, 0) / 1000); // 2026-12-27（周日）
  db.metrics.set(`srv-1|${oldTs}`, { server_id: "srv-1", ts: oldTs, cpu_pct: 5, tx_bytes: 100, rx_bytes: 0, alert_count: 0, reboot_count: 0 });
  db.metrics.set(`srv-1|${prevWeekTs}`, { server_id: "srv-1", ts: prevWeekTs, cpu_pct: 18, steal_pct: 1, mem_avail_mb: 350, mem_used_pct: 60, disk_used_pct: 68, tx_bytes: 2 * GIB, rx_bytes: 1 * GIB, alert_count: 1, reboot_count: 0 });

  const mon9 = Math.floor(Date.UTC(2026, 11, 28, 1, 5, 0) / 1000); // 2026-12-28 09:05 UTC+8
  for (const s of db.servers.values()) { s.last_seen = mon9 - 20; s.offline_since = 0; }
  const bW = dispatches.length;
  await handleScheduled(env, TEST_CFG, mon9);
  assert.equal(dispatches.length - bW, 1);
  assert.equal(dispatches[bW].body.client_payload.kind, "weekly_digest");
  assert.equal(dispatches[bW].body.client_payload.servers[0].summary.tx_gb, 2);
  assert.equal(db.metrics.has(`srv-1|${oldTs}`), false, "expired metric row must be cleaned");
  await handleScheduled(env, TEST_CFG, mon9 + 120);
  assert.equal(dispatches.length - bW, 1, "weekly digest must deduplicate");

  const dec28Night = Math.floor(Date.UTC(2026, 11, 28, 13, 5, 0) / 1000); // 2026-12-28 21:05 UTC+8
  for (const s of db.servers.values()) { s.last_seen = dec28Night - 20; s.offline_since = 0; }
  const bD = dispatches.length;
  await handleScheduled(env, TEST_CFG, dec28Night);
  assert.equal(dispatches[bD].body.client_payload.kind, "digest");

  const jan1 = Math.floor(Date.UTC(2027, 0, 1, 1, 5, 0) / 1000); // 2027-01-01 09:05 UTC+8
  for (const s of db.servers.values()) { s.last_seen = jan1 - 20; s.offline_since = 0; }
  const bM = dispatches.length;
  await handleScheduled(env, TEST_CFG, jan1);
  const mMsg = dispatches.slice(bM).find((x) => x.body.client_payload.kind === "monthly_digest");
  assert.ok(mMsg && mMsg.body.client_payload.period_label === "2026-12");
  assert.ok(mMsg.body.client_payload.servers[0].summary.tx_gb >= 2);

  // 9. 看板鉴权（fail closed / ?token= 换 SHA-256 摘要 Cookie，绝不存明文口令 / 全部 7 种视图）
  assert.equal((await handleDashboard(new Request("https://worker.example/dashboard"), { DB: db })).status, 503);
  const loginRes = await handleDashboard(new Request("https://worker.example/dashboard?token=dash-tok"), env);
  assert.equal(loginRes.status, 302);
  const setCookie = loginRes.headers.get("Set-Cookie") || "";
  assert.ok(!setCookie.includes("dash-tok"), "cookie must not expose raw DASHBOARD_TOKEN");
  const cookieMatch = setCookie.match(/sm_dash=([a-f0-9]{64})/);
  assert.ok(cookieMatch, "cookie must store 64-hex SHA-256 digest");
  const dashCookie = `sm_dash=${cookieMatch[1]}`;

  const dashHtml = await (await handleDashboard(new Request("https://worker.example/dashboard", {
    headers: { Cookie: dashCookie },
  }), env)).text();
  assert.ok(dashHtml.includes("1 小时 (1m)") && dashHtml.includes("7 天 (5m)"));

  // 明文旧 Cookie 必须被拒绝
  assert.equal((await handleApiOverview(new Request("https://worker.example/api/overview", {
    headers: { Cookie: "sm_dash=dash-tok" },
  }), env, TEST_CFG, dec28Night)).status, 401);

  assert.equal((await handleApiOverview(new Request("https://worker.example/api/overview"), env, TEST_CFG, dec28Night)).status, 401);
  const ov = await (await handleApiOverview(new Request("https://worker.example/api/overview", {
    headers: { Authorization: "Bearer dash-tok" },
  }), env, TEST_CFG, dec28Night)).json();
  assert.equal(ov.ok, true);

  for (const rng of ["1h", "6h", "24h", "7d", "30d", "weekly", "monthly"]) {
    const mr = await handleApiMetrics(new Request(`https://worker.example/api/metrics?server=srv-1&range=${rng}`, {
      headers: { Cookie: dashCookie },
    }), env, TEST_CFG, t + 600);
    assert.equal(mr.status, 200, `range=${rng} must return 200`);
    const mj = await mr.json();
    assert.equal(mj.ok, true);
    assert.ok(Array.isArray(mj.points));
  }

  // 10. 每日硬上限熔断
  const capDb = new MockD1();
  const capEnv = { ...env, DB: capDb };
  const capCfg = { ...TEST_CFG, max_dispatches_per_day: 2, cooldown_sec: 1, min_hits: 1 };
  const cs = dispatches.length;
  const ct = Math.floor(Date.UTC(2026, 11, 30, 1, 0, 0) / 1000);
  await handleReport(makeReq(makePayload({ disk: { total_gb: 6.7, avail_gb: 0.4, used_pct: 94 } })), capEnv, capCfg, ct);
  await handleReport(makeReq(makePayload({ disk: { total_gb: 6.7, avail_gb: 0.4, used_pct: 94 } })), capEnv, capCfg, ct + 10);
  await handleReport(makeReq(makePayload({ disk: { total_gb: 6.7, avail_gb: 0.4, used_pct: 94 } })), capEnv, capCfg, ct + 20);
  assert.equal(dispatches.length - cs, 3);
  assert.equal(dispatches[dispatches.length - 1].body.client_payload.kind, "quota_capped");
  const rCap = await handleReport(makeReq(makePayload({ disk: { total_gb: 6.7, avail_gb: 0.4, used_pct: 94 } })), capEnv, capCfg, ct + 30);
  assert.equal(dispatches.length - cs, 3);
  assert.equal((await rCap.json()).capped, true);
  await handleReport(makeReq(makePayload({ disk: { total_gb: 6.7, avail_gb: 0.4, used_pct: 94 } })), capEnv, capCfg, ct + 86400);
  assert.equal(dispatches.length - cs, 4);

  // 11. 新增扩展指标告警：oom_kill 瞬时告警(+500 重试) / inode / 只读盘 / iowait / fd / errs / drops / failed_units / probe
  const extDb = new MockD1();
  const extEnv = { ...env, DB: extDb };
  const extCfg = { ...TEST_CFG, min_hits: 1 };
  const et = Math.floor(Date.UTC(2026, 11, 30, 5, 0, 0) / 1000);
  await handleReport(makeReq(makePayload({ boot_id: "e1", oom_kill: 1 })), extEnv, extCfg, et);

  ghStatus = 500;
  const eBefore = dispatches.length;
  await handleReport(makeReq(makePayload({ boot_id: "e1", oom_kill: 3 })), extEnv, extCfg, et + 60);
  assert.equal(JSON.parse(extDb.servers.get("srv-1").baseline_json).oom_kill, 1, "failed oom dispatch must keep baseline");

  ghStatus = 204;
  await handleReport(makeReq(makePayload({ boot_id: "e1", oom_kill: 3 })), extEnv, extCfg, et + 120);
  assert.equal(JSON.parse(extDb.servers.get("srv-1").baseline_json).oom_kill, 3);
  assert.ok(dispatches.slice(eBefore).some((x) => x.body.client_payload.items?.some((i) => i.title === "触发内核 OOM Kill")));

  const e2Before = dispatches.length;
  await handleReport(
    makeReq(makePayload({
      boot_id: "e1",
      oom_kill: 3,
      iowait_pct: 32,
      disk: { total_gb: 6.7, avail_gb: 2.0, used_pct: 60, inode_used_pct: 96, read_only: true },
      fd: { used: 9000, max: 10000, used_pct: 90 },
      network: {
        iface: "ens5", rx_bytes: 0, tx_bytes: 0,
        rx_delta_bytes: 0, tx_delta_bytes: 0,
        daily_rx_bytes: 0, daily_tx_bytes: 0,
        monthly_rx_bytes: 0, monthly_tx_bytes: 0,
        errs_delta: 2, drops_delta: 150,
      },
      failed_units: ["certbot.service"],
      probes: [{ target: "127.0.0.1:8080", kind: "tcp", ok: false, latency_ms: 2500, error: "refused" }],
      top_procs: ["python3:320M"],
    })),
    extEnv,
    extCfg,
    et + 180
  );
  const extTitles = dispatches[e2Before].body.client_payload.items.map((x) => x.title);
  for (const must of [
    "磁盘 IOwait 过高",
    "根盘变为只读文件系统",
    "根盘 inode 告急",
    "文件句柄占用偏高",
    "网卡出现错包",
    "网卡丢包偏高",
    "存在失败的 systemd 单元",
    "探活失败: 127.0.0.1:8080",
  ]) {
    assert.ok(extTitles.includes(must), `missing alert: ${must} in ${JSON.stringify(extTitles)}`);
  }
  assert.deepEqual(dispatches[e2Before].body.client_payload.snapshot.top_procs, ["python3:320M"]);

  // 12. 秒级原始样本批量上报（Worker 侧集中计算均值 / 1s峰值 / 最低可用内存 + 兼容旧载荷 + 61 点体积 < 32 KiB）
  const rawSamples = [
    [et, 1000, 900, 10, 0, 512000, 1024000],     // baseline t=0
    [et + 1, 1100, 990, 15, 5, 409600, 1024000], // cpu 10%, iow 5%, steal 5%, avail 400 MiB
    [et + 2, 1200, 1000, 25, 5, 204800, 512000], // cpu 90%, iow 10%, steal 0%, avail 200 MiB, swap 50%
  ];
  const agg = aggregateSamples({
    memory: { total_kb: 1024000, swap_total_kb: 1024000 },
    samples: rawSamples,
  });
  assert.equal(agg.cpu_pct, 50);
  assert.equal(agg.cpu_max_pct, 90);
  assert.equal(agg.steal_pct, 2.5);
  assert.equal(agg.iowait_pct, 7.5);
  assert.equal(agg.iowait_max_pct, 10);
  assert.equal(agg.memory.avail_mb, 300);
  assert.equal(agg.memory.avail_min_mb, 200);
  assert.equal(agg.memory.swap_used_pct, 25);
  assert.equal(agg.memory.swap_used_max_pct, 50);
  assert.equal(agg.sample_count, 2);

  // 61 个原始点（覆盖完整 60s）序列化体积远小于 32 KiB
  const batch61 = Array.from({ length: 61 }, (_, i) => [et + i, 10000000 + i * 100, 9000000 + i * 80, 1000 + i, 50 + (i % 2), 450000 - i * 100, 1500000]);
  const sDb = new MockD1();
  const sEnv = { ...env, DB: sDb };
  const sPayload = makePayload({
    cpu_pct: undefined, steal_pct: undefined, iowait_pct: undefined,
    memory: { total_kb: 1024000, swap_total_kb: 1572864 },
    samples: batch61,
  });
  delete sPayload.cpu_pct;
  assert.ok(Buffer.byteLength(JSON.stringify(sPayload), "utf8") < 8192, "61-sample payload should stay well under 8 KiB");
  const rSample = await handleReport(makeReq(sPayload), sEnv, TEST_CFG, et + 300);
  assert.equal(rSample.status, 200);
  const sSnap = JSON.parse(sDb.servers.get("srv-1").last_snapshot_json);
  assert.equal(sSnap.cpu_pct, 20);
  assert.equal(sSnap.cpu_max_pct, 20);
  assert.equal(sSnap.sample_count, 60);
  assert.ok(sSnap.mem_avail_min_mb < sSnap.mem_avail_mb);
  assert.equal(sDb.metrics.get(`srv-1|${et + 300}`).cpu_pct, 20);

  // 告警详情应包含 1s 峰值/最低值
  const s2Before = dispatches.length;
  await handleReport(
    makeReq(makePayload({
      memory: { total_kb: 1024000, swap_total_kb: 1024000 },
      samples: [
        [et, 1000, 900, 0, 0, 102400, 1024000],
        [et + 1, 1100, 910, 0, 0, 102400, 1024000],
        [et + 2, 1200, 915, 0, 0, 61440, 1024000],
      ],
    })),
    sEnv,
    { ...TEST_CFG, min_hits: 1 },
    et + 360
  );
  const s2Items = dispatches[s2Before].body.client_payload.items;
  assert.ok(s2Items.some((x) => x.title === "CPU 持续偏高" && x.detail.includes("1s峰值 95%")));
  assert.ok(s2Items.some((x) => x.title === "内存严重不足" && x.detail.includes("1s最低 60 MiB")));

  console.log("ALL WORKER (3-TABLE / RAW 1S SAMPLES / DASHBOARD / DIGEST / EXTENDED METRICS / GUARDRAIL) TESTS PASSED!");
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
