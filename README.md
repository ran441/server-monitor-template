# server-monitor

极简、全免费、职责清晰的 Linux 服务器监控、历史曲线看板与邮件告警方案（**L3 架构**）：

- **服务器侧 (`agent/`)**：纯 Python 3 标准库脚本，**零第三方依赖、零公网端口、常驻内存 `0 MiB`**。统一采集全部主机指标（CPU / Steal / IOwait / 负载、内存 / Swap、根盘空间 / inode / 宿主机挂载命名空间 `/proc/1/mounts` 只读检测、日/月累计出站流量与丢包错包增量、内核 `oom_kill`、文件句柄 FD、TCP 连接统计、`systemd` 失败单元与指定服务、Docker 状态与重启计数、TLS 证书剩余天数、待重启标记、可选端口/HTTP 探活，以及资源压力或 OOM 时附带的 Top 3 内存进程），仅需填 **3 个必填参数**。
- **Cloudflare 侧 (`worker/`)**：唯一大脑（免费 Worker + D1 SQLite）。极简 **3 张表**（`servers` + `metrics`[1 分钟级保留 **35 天**] + `meta`），查询时由 SQL `GROUP BY` 实时聚合为 **`1m / 5m / 1h / 日 / 周 / 月`**；集中管理阈值、**2–3 分钟内检测整机失联**、调度日报/周报/月报，并托管受口令保护的 **纯内联 SVG 图表看板 (`/dashboard`)**——即使被监控服务器宕机仍可查看近 35 天曲线。
- **GitHub 侧 (`.github/`)**：统一代码仓库 + **唯一存放 SMTP 凭据的发件器**。纯 `repository_dispatch` 事件触发（无 `on: schedule`，避开 60 天无提交自动停用且几乎 0 分钟消耗），发送中文 HTML 告警、恢复、日报、周报与月报（自带纯 HTML 横向流量条形图）。

---

## 整体架构

```mermaid
flowchart LR
    S["Linux 服务器 (agent.py)<br/>60s oneshot · 统一采集 + 流量统计"] -->|"HTTPS POST /report<br/>Bearer REPORT_TOKEN"| W["Cloudflare Worker<br/>阈值判定 · 失联检测 · 定时调度 · 图表 API"]
    W <--> D["Cloudflare D1 (3 表)<br/>servers / metrics(35d) / meta"]
    U["浏览器 / 手机<br/>/dashboard (SHA-256 Cookie)"] <-->|"只读看板 · 纯 SVG 图表"| W
    W -->|"repository_dispatch<br/>(日限 20 次熔断)"| G["GitHub Actions<br/>send-mail.yml"]
    G -->|"SMTPS 465 / STARTTLS 587"| M["SMTP 邮箱（默认 QQ 邮箱）"]
```

---

## 目录结构

```text
server-monitor/
├── agent/
│   ├── agent.py                 # 全指标采集与日/月流量统计上报器（Python 3.7+ 标准库）
│   ├── env.example              # /etc/server-monitor.env 配置模板（3 必填 + 5 可选）
│   ├── server-monitor.service   # systemd oneshot（MemoryMax=64M，TimeoutStartSec=45s，StateDirectory）
│   ├── server-monitor.timer     # 每 60s 运行一次（OnUnitInactiveSec=60s）
│   └── install.sh               # 一键安装 / 无损升级 / --reconfigure / --uninstall
├── worker/
│   ├── src/index.js             # CF Worker 核心：上报、告警、失联、日/周/月报、API 聚合
│   ├── src/dashboard.js         # 零外部 CDN 响应式纯 SVG 图表看板（7 视图，自动合并柱状图）
│   ├── config.json              # 全局与单机阈值、报告周期、保留期集中配置（纯净 JSON）
│   ├── schema.sql               # D1 极简 3 表建表脚本（带注释，供 Wrangler CLI）
│   └── wrangler.toml            # Worker 名称、D1 绑定与 */2 Cron 声明
├── .github/
│   ├── scripts/send_mail.py     # 中文 HTML 邮件渲染（含周/月报条形图）与加密 SMTP 发件
│   └── workflows/
│       ├── send-mail.yml        # 事件驱动发件 + 手动连通性测试（支持备注 note）
│       └── deploy-worker.yml    # push worker/** 至 main 自动部署 Worker（wrangler-action@v4）
└── tests/
    ├── test_worker.mjs          # Node 全链路单测（3 表聚合/扩展指标/重试/看板鉴权/熔断）
    └── test_mail.py             # Python 邮件模板、XSS 防护与 agent 采集辅助函数单测
```

---

## 快速开始：如何 Fork / 接入你自己的监控（约 15 分钟）

> **隐私强烈建议（必看）**：
> - 如果你打算把自己的 **D1 `database_id`、域名、服务器名称或服务清单** 写进 `worker/wrangler.toml` / `worker/config.json`，**不要直接修改 Public Fork**，推荐以下任一方式：
>   1. **最佳**：点击仓库右上角 **`Use this template` → `Create a new repository` → 可见性选 `Private`（私有）**；
>   2. 或在 GitHub 上新建一个空 **Private** 仓库，本地克隆本仓库后推送到你的私有库（见 2.1 节）。
> - GitHub Actions Secrets 本身永远是加密私有的；但若使用 Public Fork，提交到文件里的 `database_id`、IP 和域名会被所有人看到。
>
> **两个常见问题先说明**：
> - **`<你的子域>.workers.dev`** 是 Cloudflare 免费送给每个账号的公网域名，无需买域名、配 Nginx 或申请 SSL 证书；3.1 节说明去哪里查找。
> - **关于创建 Worker**：本项目含多文件及 D1 / Cron 绑定，**不要**在网页编辑器里只贴单个 `index.js`；3.3 节提供了「GitHub Actions 自动创建并部署」「网页先建空 Worker 再覆盖」「Cloudflare 直连 Git」「本机 Wrangler 一键部署」4 种方式。

### 开始前准备
- 1 个支持 SMTP 的邮箱（默认 **QQ 邮箱**，亦可通过仓库 Variables 改用 163 / Gmail / 企业邮箱）
- 1 个 **GitHub 账号**
- 1 个 **Cloudflare 免费账号**（[dash.cloudflare.com](https://dash.cloudflare.com/)，**免绑卡**）
- 待监控的 **Linux 服务器**（Python ≥ 3.7、systemd、可直接或经代理访问 Cloudflare Worker）

---

### 第 0 步：锁死平台「零扣费」护栏（2 分钟）

1. **Cloudflare 确认免费零绑卡**：登录 [dash.cloudflare.com](https://dash.cloudflare.com/) → 右上角头像 → **`Billing` → `Subscriptions` / `Payment info`**，确认**未绑卡**且 Workers 为 **Free** 套餐（超额仅硬报错熔断至次日 UTC 00:00 恢复，不会扣费；勿误点升级 Paid）。
2. **GitHub 设置 Actions \$0 硬停止**：右上角头像 → **`Settings` → `Billing and plans` → `Budgets and alerts`**（或 `Spending limits`）→ 将 **Actions** 预算设为 **`$0`**，并**务必勾选 `Stop usage when budget limit is reached`**。

---

### 第 1 步：获取发件邮箱 SMTP 授权码（2 分钟，以 QQ 邮箱为例）

1. 登录 [mail.qq.com](https://mail.qq.com/) → 顶部 **`设置` → `账户`**。
2. 向下滚动至 **「POP3/IMAP/SMTP/Exchange/CardDAV/CalDAV 服务」**，开启 **`POP3/SMTP 服务`**。
3. 按页面提示完成短信验证后复制生成的 **16 位授权码**（推荐去掉空格）。
   - **意义**：QQ 邮箱不允许脚本直接用登录密码走 SMTP，此 16 位授权码即后续填入 GitHub Secret `SMTP_PASS` 的专用发件凭据。
   - 使用 **163 / Gmail / 企业邮箱** 时，同样开启 SMTP 并获取专用授权码/应用密码，再在 2.3 节通过 `Variables` 配置 `SMTP_HOST` 和 `SMTP_PORT`（如 Gmail：`smtp.gmail.com` + `587` 或 `465`）。

---

### 第 2 步：创建你的私有仓库、配 Secrets、生成 `GH_PAT` 并测邮件（4 分钟）

#### 2.1 获取仓库代码到你自己的私有库（三选一）
- **方式 A（推荐，Template 仓库开启时）**：点击本页右上角 **`Use this template` → `Create a new repository`**，名称填 `server-monitor`，可见性选 **`Private`** → **`Create repository`**，然后 `git clone https://github.com/<你的GitHub用户名>/server-monitor.git`。
- **方式 B（手动克隆并推到私有库，最通用）**：
  1. 在 GitHub 右上角 **`+` → `New repository`**，名称填 `server-monitor`，可见性选 **`Private`**，**不勾选** Add README / .gitignore → **`Create repository`**。
  2. 本地执行：
     ```bash
     git clone https://github.com/ran441/server-monitor-template.git server-monitor
     cd server-monitor
     git remote set-url origin https://github.com/<你的GitHub用户名>/server-monitor.git
     git push -u origin main
     ```
- **方式 C（Fork）**：点击右上角 **`Fork`**（注意：公开 Fork 中请勿填入真实私密域名/IP，并确保在 `Settings → Actions → General` 中已启用 Workflows）。

*(首次推送时 `worker/wrangler.toml` 中的 `database_id` 还是占位符 `REPLACE_WITH_YOUR_D1_DATABASE_ID`，自动部署工作流会友好跳过而不报错，属正常现象；第 3.3 步补齐后再推送或手动触发即可。)*

#### 2.2 获取 Cloudflare 自动部署凭据（推荐，免本机装 Node.js）
- **`CLOUDFLARE_ACCOUNT_ID`**：登录 Cloudflare → 左侧 **`Workers 和 Pages`** → 页面右侧栏复制 **32 位十六进制 `Account ID`**（也可直接从浏览器地址栏 `dash.cloudflare.com/<Account_ID>/...` 读取）。
- **`CLOUDFLARE_API_TOKEN`**：右上角头像 → **`My Profile` → `API Tokens` → `Create Token`** → 找到 **`Edit Cloudflare Workers`** 点 **`Use template`**：
  - **Permissions**：确认包含 `Account · Workers Scripts · Edit` 与 `Account · D1 · Edit`（缺 D1 请点 `+ Add more` 补充）；
  - **Account Resources**：`Include` → 选你自己的账号；
  - **TTL**：留空或设较长日期；
  - 点 **`Continue to summary` → `Create Token`**，**立刻复制 Token**（只显示一次）。

#### 2.3 配置 GitHub 仓库 Secrets（5 项）
打开你自己的仓库 → **`Settings` → `Secrets and variables` → `Actions` → `Secrets` → `New repository secret`**：

| Secret 名称（区分大小写） | 填写内容 | 作用与读取方 |
| :--- | :--- | :--- |
| `SMTP_USER` | `你的邮箱账号` | `send_mail.py` 发件邮箱账号 |
| `SMTP_PASS` | 第 1 步获取的 **授权码 / 应用密码** | `send_mail.py` SMTP 凭据（非登录密码） |
| `SMTP_TO` | 收件邮箱（多个用英文逗号分隔） | `send_mail.py` 接收告警与周期报告 |
| `CLOUDFLARE_ACCOUNT_ID` | 2.2 复制的 32 位 Account ID | `deploy-worker.yml` 指定目标 Cloudflare 账号 |
| `CLOUDFLARE_API_TOKEN` | 2.2 创建的 API Token | `deploy-worker.yml` 授权自动发布 Worker |

*(可选)* 如需切换其他邮箱，无需改代码，在 **`Variables`** 标签页新增 `SMTP_HOST`（如 `smtp.163.com`）和 `SMTP_PORT`（`465` SSL 或 `587` STARTTLS）；默认直连 `smtp.qq.com:465`。

#### 2.4 生成最小权限 GitHub PAT（`GH_PAT`，供 Cloudflare Worker 唤醒发件）
> ⚠️ **不要混淆**：`GH_PAT` **不是**填在 GitHub Secrets 里，而是后面填到 **Cloudflare Worker → 设置 → 变量和机密 → `GH_PAT`**。

1. GitHub 右上角头像 → **`Settings`** → 左侧滑到最底点 **`Developer settings`**。
2. **`Personal access tokens` → `Fine-grained tokens` → `Generate new token`**。
3. 逐项填写：
   - **Token name**：`server-monitor-dispatch`
   - **Expiration**：`Custom`（最长 1 年）或 `90 days`（记下到期日提前轮换）
   - **Repository access**：选 **`Only select repositories`** → 仅勾选你自己的 **`server-monitor`**
   - **Permissions → `Repository permissions`**（**不是** Account permissions）→ **`Contents`** 选 **`Read and write`**（调用 `repository_dispatch` 的最小权限；其余保持 `No access`）
4. 点 **`Generate token`**，**立刻复制 `github_pat_...`**（仅展示一次）。

#### 2.5 ✅ 阶段验收 ①（验证 GitHub Actions → SMTP 邮件）
进入你仓库的 **`Actions` → `Send Alert Email` → `Run workflow`**（可选填 `note` 备注）→ 等待约 20 秒变绿，确认收件箱收到 **`[测试] server-monitor 邮件推送已连通`**。
*(若 Fork 仓库看不到 Actions，请先在 `Actions` 页点击绿色按钮启用工作流；若失败报 `535`，通常是把邮箱登录密码误填进了 `SMTP_PASS`。)*

---

### 第 3 步：Cloudflare 找子域、建 D1 表、创建部署 Worker 并配机密（6 分钟）

#### 3.1 找到（或首次设置）`workers.dev` 子域
1. Cloudflare 左侧 **`Workers 和 Pages`（Workers & Pages）** → 看页面**右侧栏**的 **`Your subdomain`**（如 `abc123.workers.dev`，其中 `<你的子域>` 即 `abc123`）。
2. 首次使用若未设置，按提示免费自定义一个全网唯一前缀即可。
3. 部署后真实地址形如：`https://server-monitor.<你的子域>.workers.dev`（随时可在 Worker 的 `概览` 或 **`设置 → 域和路由`** 复制）。

#### 3.2 创建 D1 数据库并建表
- **方式 A（网页 Console，推荐）**：
  1. 左侧 **`Storage & Databases` → `D1 SQL Database` → `Create`**，名称填 **`server-monitor-db`**，区域 `Automatic` → **`Create`**，复制 **`Database ID`**。
  2. 进入 **`Console`** 标签页。
     > ⚠️ D1 网页 Console 对 `--` 注释敏感，直接粘贴带注释的 `worker/schema.sql` 可能报 `No SQL statements detected.`，**请直接复制下方纯净无注释 SQL 执行**：
  3. *(仅升级旧版表时先执行清理)*：
     ```sql
     DROP TABLE IF EXISTS alert_state;
     DROP TABLE IF EXISTS metrics_5m;
     DROP TABLE IF EXISTS metrics_hourly;
     DROP TABLE IF EXISTS metrics_daily;
     DROP TABLE IF EXISTS servers;
     ```
  4. 执行建表 SQL（若提示一次只能跑一条，请分 3 次单条执行）：
     ```sql
     CREATE TABLE IF NOT EXISTS servers (
       server_id TEXT PRIMARY KEY,
       last_seen INTEGER NOT NULL,
       offline_since INTEGER NOT NULL DEFAULT 0,
       last_offline_alert INTEGER NOT NULL DEFAULT 0,
       baseline_json TEXT NOT NULL DEFAULT '{}',
       alerts_json TEXT NOT NULL DEFAULT '{}',
       last_snapshot_json TEXT NOT NULL DEFAULT '{}'
     );

     CREATE TABLE IF NOT EXISTS metrics (
       server_id TEXT NOT NULL,
       ts INTEGER NOT NULL,
       cpu_pct REAL,
       steal_pct REAL,
       mem_avail_mb REAL,
       mem_used_pct REAL,
       disk_used_pct REAL,
       tx_bytes INTEGER NOT NULL DEFAULT 0,
       rx_bytes INTEGER NOT NULL DEFAULT 0,
       alert_count INTEGER NOT NULL DEFAULT 0,
       reboot_count INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY (server_id, ts)
     );

     CREATE TABLE IF NOT EXISTS meta (
       key TEXT PRIMARY KEY,
       value TEXT NOT NULL
     );
     ```
  5. 验证：`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;` 应返回 **`meta`、`metrics`、`servers`**。

- **方式 B（命令行 Wrangler，需 Node.js 18+）**：
  ```bash
  cd server-monitor/worker
  npx wrangler login
  npx wrangler d1 create server-monitor-db
  npx wrangler d1 execute server-monitor-db --remote --file=./schema.sql
  ```

#### 3.3 填写 `worker/wrangler.toml` 并创建/部署 Worker

编辑 **`worker/wrangler.toml`**，将 `database_id` 从占位符替换为 3.2 复制的真实 UUID：

| 参数 | 当前值 / 示例 | 说明 |
| :--- | :--- | :--- |
| `name` | `"server-monitor"` | Worker 名称及默认域名前缀 |
| `main` | `"src/index.js"` | 入口脚本路径（相对 `worker/`） |
| `compatibility_date` | `"2026-01-01"` | 运行时兼容日期（原生支持 JSON `with { type: "json" }`） |
| `[triggers] crons` | `["*/2 * * * *"]` | 每 2 分钟触发 `scheduled()`（UTC），免费账号上限 5 个仅占 1 个 |
| `binding` | `"DB"` | Worker 代码通过 `env.DB` 访问 D1，勿改 |
| `database_name` | `"server-monitor-db"` | 与 3.2 创建的 D1 名称一致 |
| `database_id` | 真实 UUID | 替换 `REPLACE_WITH_YOUR_D1_DATABASE_ID` 后 `deploy-worker.yml` 才会执行部署 |

*(可选)* 将 `worker/config.json` 中 `servers.<SERVER_ID>` 改成你自己的机器名、期望容器/服务，以及 `dashboard_url`（设为 `https://server-monitor.<你的子域>.workers.dev/dashboard`，即使服务器宕机，告警邮件按钮依然能打开看板）。

**4 种创建/部署方式（任选其一）：**
- **方式 A（推荐：GitHub Actions 自动创建并部署）**：需 2.3 已配好 CF Secrets。提交并推送 `worker/` 改动后去 **`Actions → Deploy Cloudflare Worker`** 等待变绿（本项目已使用 `cloudflare/wrangler-action@v4`），刷新 Cloudflare `Workers 和 Pages` 即可看到 `server-monitor`。
- **方式 B（网页先建空 Worker，再覆盖发布）**：`Workers 和 Pages → 创建 → Workers → 创建 Worker`，名称填 **`server-monitor`** → **`部署`**，之后再用方式 A 或方式 D 覆盖发布（勿只粘贴单个 `index.js`）。
- **方式 C（Cloudflare 直连 Git 存储库）**：`创建 → Workers → 连接到 Git`，选择 `server-monitor` / `main`，**根目录 `worker`**、构建命令留空、部署命令 `npx wrangler deploy`。使用本方式时请删除或禁用 `.github/workflows/deploy-worker.yml` 防重复部署。
- **方式 D（本机 Wrangler 部署）**：`cd server-monitor/worker && npx wrangler deploy`。

#### 3.4 配置 4 个 Worker 加密机密（Secrets）
1. 先在本机生成 2 个强随机密钥（Python / Node 任选其一）：
   ```bash
   # Python
   python3 -c "import secrets; print('REPORT_TOKEN=sm_' + secrets.token_hex(24)); print('DASHBOARD_TOKEN=db_' + secrets.token_hex(24))"
   # 或 Node.js
   node -e "const c=require('crypto');console.log('REPORT_TOKEN=sm_'+c.randomBytes(24).toString('hex'));console.log('DASHBOARD_TOKEN=db_'+c.randomBytes(24).toString('hex'))"
   ```
2. 进入 Cloudflare **`Workers 和 Pages → server-monitor → 设置 → 变量和机密 → + 添加`**（**类型选 `机密 / Secret`**）：
   | 名称（区分大小写） | 填写内容 | 作用 |
   | :--- | :--- | :--- |
   | `REPORT_TOKEN` | 刚生成的 `sm_...` | 上报鉴权密钥，须与服务器 `/etc/server-monitor.env` 一致 |
   | `DASHBOARD_TOKEN` | 刚生成的 `db_...` | `/dashboard` 登录口令（Cookie 仅存其 SHA-256 摘要；未配时默认 `503` 关闭看板） |
   | `GH_REPO` | `<你的GitHub用户名>/server-monitor` | 目标 GitHub 仓库（勿带 `https://github.com/` 或 `.git`） |
   | `GH_PAT` | 2.4 步生成的 `github_pat_...` | 唤醒 `send-mail.yml` 发邮件的令牌 |
3. **填完务必点击页面底部 `部署`（Deploy）按钮生效**；后续重跑 Wrangler 部署不会清除网页配置的 Secrets。
4. 在 **`设置 → 绑定`** 确认存在 `DB → server-monitor-db`，在 **`设置 → 触发事件`** 确认存在 `Every 2 minutes`（`*/2 * * * *`）。

#### 3.5 ✅ 阶段验收 ②（验证 Worker、鉴权与看板登录）
```bash
curl -sS https://server-monitor.<你的子域>.workers.dev/health
# 期望返回 {"ok":true}

curl -sS -i -X POST https://server-monitor.<你的子域>.workers.dev/report -d "{}"
# 期望返回 HTTP 401

curl -sS -i https://server-monitor.<你的子域>.workers.dev/api/overview
# 期望返回 HTTP 401
```
*(Windows PowerShell 请将 `curl` 换成 `curl.exe`。)*
浏览器打开 `https://server-monitor.<你的子域>.workers.dev/dashboard`，输入 `DASHBOARD_TOKEN` 应可正常登录。

---

### 第 4 步：在云服务器安装 `agent` 并做端到端验收（3 分钟）

1. **上传 `agent/` 目录**（推荐方式 A `scp`，免在服务器登录 GitHub）：
   - **方式 A（推荐 `scp`；路径、用户名、IP 按目标机器替换）**：
     ```bash
     # Linux / macOS / Windows PowerShell 通用
     scp -r -i <你的SSH私钥路径> ./agent <用户名>@<服务器IP>:~/server-monitor-agent
     ```
   - **方式 B（在服务器上直接 `git clone`）**：克隆你自己的私有仓库（密码处填 `Contents: Read-only` PAT 或使用 Deploy Key）。注意：若使用 AWS 等云厂商，请通过 SSH / 实例连接进入**目标云服务器本身**执行，而不是在浏览器 CloudShell 中执行。

2. **可选：查看本机网卡 / 服务 / 容器名**
   ```bash
   ip route show default
   systemctl list-units --type=service --state=running --no-pager
   docker ps --format '{{.Names}}'
   ```

3. **执行一键安装**（交互式或非交互均可；升级重跑自动保留原配置与流量状态）：
   ```bash
   # 交互式（依次引导输入 3 必填 + 5 可选）
   sudo bash ~/server-monitor-agent/install.sh
   ```
   或非交互示例：
   ```bash
   sudo SERVER_ID=my-server \
        REPORT_URL=https://server-monitor.<你的子域>.workers.dev/report \
        REPORT_TOKEN='<与CF相同的sm_xxx密钥>' \
        WATCH_SERVICES=nginx,docker \
        WATCH_CERTS=/etc/letsencrypt/live/example.com/fullchain.pem \
        WATCH_PORTS= \
        WATCH_URLS= \
        bash ~/server-monitor-agent/install.sh
   ```
   看到 `[ok] 首次上报成功！` 即完成安装。

   **落地文件清单：**
   | 路径 | 权限 | 作用 |
   | :--- | :--- | :--- |
   | `/opt/server-monitor/agent.py` | `0755 root:root` | 采集上报主脚本 |
   | `/etc/server-monitor.env` | `0600 root:root` | 配置与 `REPORT_TOKEN`（仅 root 可读） |
   | `/etc/systemd/system/server-monitor.{service,timer}` | `0644` | `oneshot`（`MemoryMax=64M`、`TimeoutStartSec=45s`）+ 60s 定时器 |
   | `/run/server-monitor/last.json` | `0700`（tmpfs） | 内存盘缓存 CPU tick 与 `oom_kill` 基准 |
   | `/var/lib/server-monitor/traffic.json` | `0700` | 持久化日/月累计流量及 `errs`/`drops` 补报队列 |

4. **✅ 阶段验收 ③（心跳 + 看板 + `GH_PAT` 实弹演练）**
   ```bash
   systemctl list-timers server-monitor.timer --no-pager
   sudo journalctl -u server-monitor.service -n 10 --no-pager
   ```
   在 D1 Console 查询：
   ```sql
   SELECT server_id, datetime(last_seen, 'unixepoch', '+8 hours') AS last_seen_utc8, offline_since FROM servers;
   SELECT COUNT(*) AS metric_rows FROM metrics;
   ```
   刷新 `/dashboard` 应看到机器在线卡片与最新指标。建议做一次 **失联/恢复演练**（此步同时首次验通 `CF Worker → GH_PAT → GitHub Actions → 邮箱` 链路；若 4 分钟未收到邮件，查看 Worker `日志 → 实时日志`）：
   ```bash
   sudo systemctl stop server-monitor.timer     # 等 3~4 分钟应收到 [失联告警] 邮件
   sudo systemctl start server-monitor.timer
   sudo systemctl start server-monitor.service  # 等 20~30 秒应收到 [已恢复] 邮件
   ```

### ✅ 上线最终核对清单
- [ ] **第 0 步**：Cloudflare 免绑卡 Free 套餐；GitHub Actions 预算 `$0` 且开启超额硬停止
- [ ] **第 1 步**：发件邮箱已开启 SMTP 并取得授权码
- [ ] **第 2 步**：私有库配齐 5 个 Secrets；`Send Alert Email` 手动测试收到邮件；已按 2.4 生成 `github_pat_...`
- [ ] **第 3 步**：D1 已建好 `meta` / `metrics` / `servers` 3 张表；`wrangler.toml` 已填入真实 `database_id`；Worker `server-monitor` 已部署且绑定 `DB` 与 `*/2 * * * *`；已填 4 个机密并点击 **`部署`**
- [ ] **第 4 步**：服务器 `install.sh` 上报成功；D1 有记录；`/dashboard` 可看曲线；失联/恢复演练收到邮件

---

## 多机扩容与日常运维

### 1. 接入第 2 台 / 国内服务器
- 无需改代码或 Secrets：换一个新的 **`SERVER_ID`**（如 `cn-ecs`，**严禁重名**），填入相同的 `REPORT_URL` 与 `REPORT_TOKEN` 跑 `install.sh` 即可自动纳管并继承 `defaults` 阈值。
- **国内机器网络排查**：先执行 `curl -sS -m 10 https://server-monitor.<你的子域>.workers.dev/health`：
  - 返回 `{"ok":true}` 直接安装；
  - 若超时/被重置，在 Cloudflare 给 Worker 免费绑定自定义域名（`设置 → 域和路由 → + 添加 → 自定义域`），把 `REPORT_URL` 换成该域名即可；若有合规 HTTPS 代理，也可在 `/etc/server-monitor.env` 添加 `HTTPS_PROXY=http://代理:端口`。
- 如国内机器为固定带宽包月（不适用 100 GiB 免费流量），可在 `worker/config.json` 为该机器设 `"thresholds": { "monthly_tx_warn_gb": 0, "monthly_tx_crit_gb": 0 }`。

### 2. 常用运维与轮换命令
- 本地只读预览采集 JSON：`sudo /opt/server-monitor/agent.py --dry-run`
- 查看上报日志：`sudo journalctl -u server-monitor.service -n 20`
- 修改参数：`sudo bash ~/server-monitor-agent/install.sh --reconfigure`（支持全部 8 项）
- 无损升级脚本：上传新 `agent/` 后重跑 `sudo bash ~/server-monitor-agent/install.sh`（自动保留配置与流量基线）
- 彻底卸载：`sudo bash ~/server-monitor-agent/install.sh --uninstall`
- 改阈值 / 增减监控容器：直接在 GitHub 网页改 `worker/config.json` 提交，约 30 秒自动生效（不丢 CF Secrets）
- 轮换 `GH_PAT`：按 2.4 重建 → 更新 CF Worker `GH_PAT` 并点 **`部署`**
- 轮换 `REPORT_TOKEN`：先更新 CF Worker `REPORT_TOKEN` 并点 **`部署`**，再在各服务器跑 `--reconfigure`
- **环境提示**：
  - `server-monitor.service` 启用了 `ProtectHome=true`，`WATCH_CERTS` 勿放 `/root` 或 `/home` 下；
  - 根盘只读检测读取宿主机 `/proc/1/mounts`，因此保留 `ProtectSystem=strict` 沙箱不会误报 `/` 只读；
  - 本地 HTTPS 自签端口建议用 `WATCH_PORTS` 做 TCP 探活。

### 3. 常见问题排查（FAQ）

| 现象 | 常见原因 | 解法 |
| :--- | :--- | :--- |
| D1 网页 Console 报 `No SQL statements detected.` | 解析器对 `--` 注释块敏感 | 复制本 README 3.2 节的无注释 SQL 执行，或改用 `npx wrangler d1 execute` |
| 自动部署报 `with { type: "json" }` 错误 | 旧版 `wrangler-action@v3` 不支持 JSON Import Attributes | 确认 `.github/workflows/deploy-worker.yml` 使用 `cloudflare/wrangler-action@v4` |
| 测试邮件报 `SMTPAuthenticationError (535)` | `SMTP_PASS` 误填成登录密码或授权码失效 | 重新生成 SMTP 授权码更新 GitHub Secret `SMTP_PASS` |
| 上报报 `HTTP 401 unauthorized` | 两端 `REPORT_TOKEN` 不一致 | 核对服务器与 CF Worker（确认已点 **`部署`**） |
| 上报报 `HTTP 403` | 超出 `max_servers` 或开了 `strict_server_whitelist` | 检查 `worker/config.json` |
| 看板提示「尚未配置 DASHBOARD_TOKEN」 | CF Secrets 缺 `DASHBOARD_TOKEN` 或未点 `部署` | 按 3.4 添加并点击 **`部署`** |
| D1 有数据但未收到告警邮件 | `GH_REPO` 格式错或 `GH_PAT` 权限不足/过期 | 确认 `GH_REPO` 为 `用户名/仓库名`，PAT 有 `Contents: Read and write`；查 Worker 实时日志 |
| 推送 `worker/` 后自动部署跳过 | `wrangler.toml` 仍是占位符或缺 CF Secrets | 确认已填真实 `database_id` 及 `CLOUDFLARE_*` Secrets |
| 提示 `install.sh: No such file or directory` | 在云厂商网页 CloudShell 而非目标服务器 SSH 中执行 | 先 SSH / 实例连接登录到目标 Linux 服务器后再运行 |

---

## D1 数据库表结构（3 表，0 额外二级索引）

### 1. `servers`（每台机固定 1 行）
| 字段 | 类型 / 默认值 | 说明 |
| :--- | :--- | :--- |
| `server_id` | `TEXT PRIMARY KEY` | 服务器唯一标识 |
| `last_seen` | `INTEGER NOT NULL` | 最近上报 Unix 秒时间戳 |
| `offline_since` | `INTEGER DEFAULT 0` | `0`=在线；`>0`=本次失联起始时间戳 |
| `last_offline_alert` | `INTEGER DEFAULT 0` | 上次失联告警/复提醒时间戳 |
| `baseline_json` | `TEXT DEFAULT '{}'` | `boot_id`、`oom_kill`、`container_restarts` 检测基线 |
| `alerts_json` | `TEXT DEFAULT '{}'` | 活跃告警防抖与瞬时冷却状态机（健康时 `'{}'`，同行原子更新） |
| `last_snapshot_json` | `TEXT DEFAULT '{}'` | 最近一次精简快照 JSON（失联告警与看板卡片直读） |

### 2. `metrics`（1 分钟级流水，保留 `retention_days` = 35 天）
| 字段 | 类型 / 默认值 | 说明 |
| :--- | :--- | :--- |
| `server_id`, `ts` | `PRIMARY KEY` | 联合主键自带索引 |
| `cpu_pct`, `steal_pct` | `REAL` | CPU 与 Steal 占比（%） |
| `mem_avail_mb`, `mem_used_pct` | `REAL` | 可用内存（MiB）与已用占比（%） |
| `disk_used_pct` | `REAL` | 根盘 `/` 已用占比（%） |
| `tx_bytes`, `rx_bytes` | `INTEGER DEFAULT 0` | 本周期出/入站流量增量（字节，支持失败补报） |
| `alert_count`, `reboot_count` | `INTEGER DEFAULT 0` | 本周期告警/重启标记（`1`/`0`），供日/周/月报汇总 |

### 3. `meta`（全局状态，固定 ≤ 5 行）
| `key` | 说明 |
| :--- | :--- |
| `daily_quota` | 全局每日发件配额熔断 JSON |
| `last_digest_slot` / `last_weekly_slot` / `last_monthly_slot` | 日报 / 周报 / 月报去重槽位 |
| `last_cleanup_date` | 最近一次按机器分批清理过期 `metrics` 的北京时间日期 |

---

## 零扣费与免费额度核算

**Cloudflare D1 Free（10 万写/天、500 万读/天、5 GB）**，单台机每天写入 = `1,440 (servers) + 1,440 (metrics) + 1,440 (清理)` = **`4,320` 写/天**：

| 服务器数 | 每日写入 | 35 天存储（~100 B/行） | 免费额度占比 |
| :--- | :--- | :--- | :--- |
| 1 台 | `4,320` | ~5 MB | **4.3%** 写 / **0.1%** 存储 |
| 5 台 | `21,600` | ~25 MB | **21.6%** 写 / **0.5%** 存储 |
| 10 台 | `43,200` | ~50 MB | **43.2%** 写 / **1.0%** 存储 |

- **GitHub Actions**：固定 `ubuntu-latest`（1x 计费）；默认日报 + 周报 + 月报 ≈ **35 封/月**（耗约 15 分钟 / 2,000 免费分钟）。
- **内置熔断**：`max_dispatches_per_day: 20`（触顶补发 1 封熔断通知后当日静默）、`instant_cooldown_sec: 1800`、`max_servers: 10`。

---

## Worker 接口清单

| 方法 / 路径 | 鉴权 | 用途 |
| :--- | :--- | :--- |
| `GET /health` | 公开 | 存活探测（`{"ok":true}`） |
| `POST /report` | `Bearer <REPORT_TOKEN>` | 上报指标（上限 32 KiB UTF-8） |
| `GET /dashboard` | Cookie `sm_dash`（支持 `?token=` 登录跳转） | 响应式纯 SVG 图表看板 / 登录页 |
| `POST /dashboard/login` | 表单 `token` | 写入 `SHA-256(DASHBOARD_TOKEN)` `HttpOnly; Secure; SameSite=Lax` Cookie |
| `POST /dashboard/logout` | — | 清除 Cookie |
| `GET /api/overview` | Bearer 或 Cookie `sm_dash` | 全部服务器实时状态、快照与今日在线率 SLA |
| `GET /api/metrics?server=<id>&range=<r>` | Bearer 或 Cookie `sm_dash` | `r`：`1h` / `6h` / `24h` / `7d` / `30d` / `weekly` / `monthly` |

---

## 参数字典

### 1. 服务器端 `/etc/server-monitor.env`
| 参数名 | 必填 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `SERVER_ID` | **必填** | `hostname` | 唯一标识（`^[A-Za-z0-9._-]{1,64}$`），与 `config.json` 对应 |
| `REPORT_URL` | **必填** | — | 上报地址，强制 `https://` |
| `REPORT_TOKEN` | **必填** | — | 与 CF Worker Secret `REPORT_TOKEN` 一致 |
| `WATCH_SERVICES` | 可选 | 空 | 逗号分隔的 systemd 服务名 |
| `WATCH_CERTS` | 可选 | 空 | 逗号分隔的 TLS 证书绝对路径（避开 `/root`、`/home`） |
| `NET_IFACE` | 可选 | 空 | 主出口网卡名（留空自动探测启用且最低 Metric 网卡） |
| `WATCH_PORTS` | 可选 | 空 | 逗号分隔的本地 TCP 探活端口（如 `127.0.0.1:8080,443`） |
| `WATCH_URLS` | 可选 | 空 | 逗号分隔的本地 HTTP(S) 健康检查 URL（总预算保护 10s） |

### 2. `worker/config.json`（纯净 JSON，无注释键）

**全局调度、报告与护栏：**
| 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `offline_timeout_sec` | `180` | 失联超时秒数（最低保护 90s） |
| `offline_remind_sec` | `21600` | 持续离线复提醒间隔（`0` 仅报 1 次） |
| `cooldown_sec` | `3600` | 同一持续阈值告警冷却（秒） |
| `instant_cooldown_sec` | `1800` | 瞬时事件（重启 / OOM Kill / 容器闪崩）冷却（秒） |
| `min_hits` | `2` | 波动类指标连续命中次数防抖 |
| `max_dispatches_per_day` | `20` | 单日全局发件硬上限（北京时间 00:00 清零） |
| `max_servers` | `10` | 最大登记服务器数 |
| `strict_server_whitelist` | `false` | `true` 时仅放行 `servers` 中显式登记的 ID |
| `daily_digest_hour_utc8` | `21` | 日报整点（`null` 关闭） |
| `weekly_digest_day_utc8` / `hour_utc8` | `1` / `9` | 周报星期（1=周一..7=周日）与整点（`null` 关闭） |
| `monthly_digest_hour_utc8` | `9` | 每月 1 号月报整点（`null` 关闭） |
| `retention_days` | `35` | `metrics` 明细保留天数 |

**`defaults` 默认阈值（单机可在 `servers.<id>.thresholds` 中覆盖）：**
| 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `cpu_max_pct` | `85` | `warn`：CPU ≥ 85%（连续 `min_hits` 次） |
| `steal_max_pct` | `25` | `warn`：Steal ≥ 25% |
| `iowait_max_pct` | `25` | `warn`：IOwait ≥ 25%（`0` 关闭） |
| `mem_avail_min_mb` / `mem_avail_crit_mb` | `150` / `80` | 可用内存偏低 / 严重不足（MiB） |
| `swap_max_pct` | `50` | `warn`：Swap 已用占比 ≥ 50% |
| `disk_max_pct` / `disk_crit_pct` | `85` / `92` | 根盘空间偏紧 / 告急（%，1 次即报） |
| `inode_max_pct` / `inode_crit_pct` | `85` / `95` | 根盘 inode 偏紧 / 告急（%，1 次即报） |
| `fd_max_pct` | `85` | `warn`：文件句柄占比 ≥ 85%（`0` 关闭） |
| `net_errs_warn` / `net_drops_warn` | `1` / `100` | `warn`：周期内网卡新增错包 / 丢包（`0` 关闭） |
| `tcp_estab_max` / `tcp_tw_max` | `0` / `0` | `warn`：TCP 连接上限（默认 `0` 关闭，仅入快照） |
| `cert_min_days` / `cert_crit_days` | `3` / `1.5` | TLS 证书临期 / 即将过期（天） |
| `monthly_tx_free_gb` | `100` | 月度免费出站流量基准（GiB） |
| `monthly_tx_warn_gb` / `monthly_tx_crit_gb` | `75` / `90` | 月出站流量提醒 / 告急（GiB，`0` 关闭） |

> 内置自动告警（无需额外开关）：内核 `oom_kill` 递增、根盘只读（`ro`，基于 `/proc/1/mounts`）、`systemd --failed` 单元、`WATCH_PORTS`/`WATCH_URLS` 探活失败。

**`servers.<SERVER_ID>` 单机配置：** `display_name`、`expected_containers`、`expected_services`、`dashboard_url`、`thresholds`。

---

## 本地自测

```bash
node tests/test_worker.mjs
python -B tests/test_mail.py
```

## License

[MIT](./LICENSE)
