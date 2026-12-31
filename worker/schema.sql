-- ============================================================================
-- Cloudflare D1 数据库初始化脚本（SQLite 语法，极简 3 张表，0 额外二级索引）
--
-- 表职责划分：
--   1) servers ：服务器基本信息、失联状态、重启基线、活跃告警状态机、最新快照（每台机固定 1 行）
--   2) metrics ：1 分钟级原始指标明细（默认保留近 35 天，查询时由 SQL GROUP BY 聚合为
--                1m / 5m / 1h / 日 / 周 / 月，无需维护多张降采样表）
--   3) meta    ：全局级状态（固定 <= 5 行：日配额熔断 + 日/周/月报去重 + 清理日期）
--
-- 执行方式（初始化执行一次即可，幂等支持重复运行）：
--   npx wrangler d1 execute server-monitor-db --remote --file=./schema.sql
--   或在 Cloudflare 控制台 D1 -> Console 标签页直接粘贴执行
--
-- 免费额度参考（Cloudflare Workers Free Plan：10 万写/天、500 万读/天、5 GB）：
--   - 单台机：1,440(心跳) + 1,440(明细插入) + 1,440(过期清理) = 4,320 写/天（占 4.3%）
--   - 5 台机约 2.16 万写/天，10 台机约 4.32 万写/天，均远低于 10 万免费上限
--   - 存储量：单台机 35 天 ≈ 50,400 行（约 5 MB），仅占 5 GB 的 0.1%
-- ============================================================================

-- 表 1：servers —— 每台被监控服务器固定 1 行（差值/累计基线全部由 Worker 在此维护）
CREATE TABLE IF NOT EXISTS servers (
  -- 主键：服务器唯一标识，与服务器 /etc/server-monitor.env 中的 SERVER_ID 一致
  server_id TEXT PRIMARY KEY,
  -- 最近一次成功收到该机器上报的 Unix 秒级时间戳
  last_seen INTEGER NOT NULL,
  -- 本次失联的起始时间戳：0 = 在线；> 0 = 已确认失联并成功发出失联告警
  offline_since INTEGER NOT NULL DEFAULT 0,
  -- 上一次发送失联告警/复提醒的 Unix 时间戳（控制 offline_remind_sec 复提醒间隔）
  last_offline_alert INTEGER NOT NULL DEFAULT 0,
  -- 检测差分基线 JSON：{"boot_id":"...","oom_kill":0,"container_restarts":{...},"net":{"iface":"...","rx_bytes":0,"tx_bytes":0,"errs":0,"drops":0,"day":"...","month":"...","daily_tx":0,"monthly_tx":0}}
  baseline_json TEXT NOT NULL DEFAULT '{}',
  -- 活跃告警与瞬时冷却状态机 JSON（健康状态下为 '{}'，与 servers 同行原子写入）
  alerts_json TEXT NOT NULL DEFAULT '{}',
  -- 最近一次精简指标快照 JSON（失联告警与看板顶部卡片直接读取）
  last_snapshot_json TEXT NOT NULL DEFAULT '{}'
);

-- 表 2：metrics —— 1 分钟级统一指标流水（保留近 35 天，覆盖 1h/6h/24h/7d/30d 及日/周/月汇总）
CREATE TABLE IF NOT EXISTS metrics (
  -- 所属服务器 ID
  server_id TEXT NOT NULL,
  -- 上报 Unix 秒级时间戳
  ts INTEGER NOT NULL,
  -- CPU 总使用率（%）与 Steal 抢占占比（%）
  cpu_pct REAL,
  steal_pct REAL,
  -- 可用内存（MiB）与已用内存百分比（%）
  mem_avail_mb REAL,
  mem_used_pct REAL,
  -- 根盘已用百分比（%）
  disk_used_pct REAL,
  -- 距上次成功上报以来的出站与入站流量增量（字节，由 Worker 基于 baseline_json.net 差值计算，天然支持失败补齐）
  tx_bytes INTEGER NOT NULL DEFAULT 0,
  rx_bytes INTEGER NOT NULL DEFAULT 0,
  -- 本次上报是否触发了告警（1/0）或检测到系统重启（1/0），供日/周/月汇总统计事件次数
  alert_count INTEGER NOT NULL DEFAULT 0,
  reboot_count INTEGER NOT NULL DEFAULT 0,
  -- 联合主键自带 (server_id, ts) B-Tree 索引，按机器+时间区间查询高效且无需额外索引
  PRIMARY KEY (server_id, ts)
);

-- 表 3：meta —— 全局系统级轻量键值状态表（固定最多 5 行）
-- 使用的 key：
--   1) 'daily_quota'       ：当日全局发件配额 JSON（{"date":"YYYY-MM-DD","count":N,"capped_notified":false}）
--   2) 'last_digest_slot'  ：最近一次每日巡检日报去重槽位（如 "2026-12-30-21"）
--   3) 'last_weekly_slot'  ：最近一次周报去重槽位（如 "2026-W53"）
--   4) 'last_monthly_slot' ：最近一次月报去重槽位（如 "2026-12"）
--   5) 'last_cleanup_date' ：最近一次执行 metrics 过期清理的北京时间日期（如 "2026-12-30"）
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
