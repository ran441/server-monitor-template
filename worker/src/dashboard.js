/**
 * Cloudflare Worker 托管的极简响应式 SVG 图表看板（零外部 CDN 依赖，移动端浏览器友好）
 *
 * 设计要点：
 *  - 所有动态数据一律通过 textContent / DOM API 渲染，彻底防 XSS；
 *  - 使用纯内联 SVG 绘制折线图与柱状图，不依赖外网 CDN（国内与移动端网络均可秒开）；
 *  - 支持 1h(1m) / 6h(5m) / 24h(5m) / 7d(5m) / 30d(1h) / 周汇总 / 月汇总 7 种视图。
 */

/** 登录页 HTML（当未配置有效 Cookie 时展示，不泄露任何服务器信息）。 */
export function renderLoginHTML(errorMsg = "") {
  const errHtml = errorMsg
    ? `<div style="background:#fef2f2;color:#dc2626;border:1px solid #fecaca;border-radius:8px;padding:8px 12px;font-size:13px;margin-bottom:14px;">${errorMsg
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")}</div>`
    : "";
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>server-monitor 登录</title>
  <style>
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:18px;
      background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;color:#0f172a}
    .card{width:100%;max-width:360px;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px 24px;box-shadow:0 4px 20px rgba(15,23,42,.06)}
    h1{margin:0 0 6px;font-size:20px}
    p{margin:0 0 18px;font-size:13px;color:#64748b}
    input{width:100%;padding:11px 12px;border:1px solid #cbd5e1;border-radius:10px;font-size:14px;outline:none}
    input:focus{border-color:#0f172a}
    button{width:100%;margin-top:12px;padding:11px;border:0;border-radius:10px;background:#0f172a;color:#fff;font-size:14px;font-weight:600;cursor:pointer}
    button:active{opacity:.9}
  </style>
</head>
<body>
  <form class="card" method="POST" action="/dashboard/login">
    <h1>server-monitor</h1>
    <p>请输入只读看板访问口令（DASHBOARD_TOKEN）</p>
    ${errHtml}
    <input type="password" name="token" placeholder="访问口令" autocomplete="current-password" required autofocus>
    <button type="submit">进入监控看板</button>
  </form>
</body>
</html>`;
}

/** 主监控看板单页 HTML（通过 /api/overview 与 /api/metrics 拉取实时及历史汇总数据）。 */
export function renderDashboardHTML() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>server-monitor 监控看板</title>
  <style>
    :root{--bg:#f1f5f9;--card:#fff;--line:#e2e8f0;--ink:#0f172a;--muted:#64748b;--ok:#059669;--ok-bg:#ecfdf5;--bad:#dc2626;--bad-bg:#fef2f2;--blue:#2563eb;--amber:#d97706;--violet:#7c3aed}
    *{box-sizing:border-box}
    body{margin:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;padding:14px}
    .wrap{max-width:1080px;margin:0 auto}
    header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px}
    .brand{display:flex;align-items:center;gap:10px}
    .brand h1{margin:0;font-size:19px}
    .brand span{font-size:12px;color:var(--muted)}
    .actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
    select,button{font-family:inherit;font-size:13px;border:1px solid var(--line);background:#fff;color:var(--ink);border-radius:9px;padding:7px 11px;cursor:pointer}
    button.active{background:var(--ink);color:#fff;border-color:var(--ink)}
    .tabs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}
    .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-bottom:12px}
    .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px}
    .kpi-label{font-size:12px;color:var(--muted);margin-bottom:4px}
    .kpi-val{font-size:20px;font-weight:700;letter-spacing:-.2px}
    .kpi-sub{font-size:11.5px;color:var(--muted);margin-top:3px}
    .badge{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:700}
    .badge.ok{background:var(--ok-bg);color:var(--ok)}
    .badge.bad{background:var(--bad-bg);color:var(--bad)}
    .srv-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px;margin-bottom:14px}
    .srv-card{cursor:pointer;transition:border-color .15s}
    .srv-card.sel{border-color:var(--ink);box-shadow:0 0 0 1px var(--ink)}
    .srv-top{display:flex;justify-content:space-between;align-items:center;margin-bottom:6px}
    .srv-meta{font-size:12px;color:var(--muted);line-height:1.6}
    .charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px;margin-bottom:12px}
    .chart-head{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:8px}
    .chart-title{font-size:14px;font-weight:700}
    .chart-note{font-size:11.5px;color:var(--muted)}
    svg.plot{width:100%;height:190px;display:block;overflow:visible}
    .table-wrap{overflow-x:auto}
    table{width:100%;border-collapse:collapse;font-size:12.5px}
    th,td{padding:8px 10px;border-bottom:1px solid #eef2f6;text-align:left;white-space:nowrap}
    th{color:var(--muted);font-weight:600}
    .empty{padding:28px;text-align:center;color:var(--muted);font-size:13px}
    .tip{font-size:11.5px;color:var(--muted);margin-top:6px;text-align:right}
    @media (max-width:640px){.charts{grid-template-columns:1fr}}
  </style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <h1>server-monitor</h1>
      <span id="updatedAt">加载中...</span>
    </div>
    <div class="actions">
      <select id="serverSel" aria-label="选择服务器"></select>
      <button id="refreshBtn" type="button">刷新</button>
      <form method="POST" action="/dashboard/logout" style="margin:0"><button type="submit">退出</button></form>
    </div>
  </header>

  <div id="srvList" class="srv-list"></div>

  <div class="tabs" id="rangeTabs">
    <button type="button" data-range="1h">1 小时 (1m)</button>
    <button type="button" data-range="6h">6 小时 (5m)</button>
    <button type="button" data-range="24h" class="active">24 小时 (5m)</button>
    <button type="button" data-range="7d">7 天 (5m)</button>
    <button type="button" data-range="30d">30 天 (1h)</button>
    <button type="button" data-range="weekly">周汇总</button>
    <button type="button" data-range="monthly">月汇总</button>
  </div>

  <div id="kpiGrid" class="grid"></div>
  <div id="chartsArea" class="charts"></div>
  <div class="card">
    <div class="chart-head">
      <div class="chart-title" id="tableTitle">汇总明细</div>
      <div class="chart-note" id="tableNote"></div>
    </div>
    <div class="table-wrap" id="tableWrap"></div>
  </div>
  <div class="tip">数据托管于 Cloudflare D1 · 即使被监控服务器宕机仍可查看历史曲线</div>
</div>

<script>
(function(){
  const SVG_NS = "http://www.w3.org/2000/svg";
  let state = { servers: [], serverId: "", range: "24h" };

  function el(tag, attrs, text){
    const n = document.createElement(tag);
    if(attrs){ for(const k in attrs) n.setAttribute(k, attrs[k]); }
    if(text !== undefined) n.textContent = String(text);
    return n;
  }
  function svgEl(tag, attrs){
    const n = document.createElementNS(SVG_NS, tag);
    if(attrs){ for(const k in attrs) n.setAttribute(k, attrs[k]); }
    return n;
  }
  function fmtGb(bytes){
    const gb = (Number(bytes || 0) / (1024 ** 3));
    return gb >= 1 ? gb.toFixed(2) + " GiB" : (Number(bytes || 0) / (1024 ** 2)).toFixed(1) + " MiB";
  }
  function fmtNum(v, unit, d){
    if(v === null || v === undefined || Number.isNaN(Number(v))) return "-";
    return Number(v).toFixed(d === undefined ? 1 : d) + (unit || "");
  }

  function renderLineChart(container, title, note, points, series, yUnit, yFixedMax){
    const card = el("div", { class: "card" });
    const head = el("div", { class: "chart-head" });
    head.appendChild(el("div", { class: "chart-title" }, title));
    head.appendChild(el("div", { class: "chart-note" }, note));
    card.appendChild(head);

    if(!points.length){
      card.appendChild(el("div", { class: "empty" }, "暂无数据，等待采集跨周期入库"));
      container.appendChild(card);
      return;
    }

    const W = 480, H = 175, PL = 42, PR = 12, PT = 12, PB = 26;
    const pw = W - PL - PR, ph = H - PT - PB;
    let maxVal = yFixedMax || 0;
    if(!yFixedMax){
      for(const s of series){
        for(const p of points){
          const v = Number(p[s.key]);
          if(Number.isFinite(v) && v > maxVal) maxVal = v;
        }
      }
      maxVal = maxVal > 0 ? maxVal * 1.15 : 10;
    }

    const svg = svgEl("svg", { class: "plot", viewBox: "0 0 " + W + " " + H });
    for(let i = 0; i <= 4; i++){
      const y = PT + ph - (ph * i / 4);
      const val = (maxVal * i / 4);
      svg.appendChild(svgEl("line", { x1: PL, y1: y, x2: W - PR, y2: y, stroke: "#e2e8f0", "stroke-width": 1 }));
      const lbl = svgEl("text", { x: PL - 6, y: y + 4, "text-anchor": "end", fill: "#64748b", "font-size": 10 });
      lbl.textContent = (val >= 100 ? Math.round(val) : Number(val.toFixed(1))) + (yUnit || "");
      svg.appendChild(lbl);
    }

    const xOf = (i) => points.length <= 1 ? PL + pw / 2 : PL + (pw * i / (points.length - 1));
    const yOf = (v) => PT + ph - Math.max(0, Math.min(1, v / maxVal)) * ph;

    for(const s of series){
      let d = "", started = false;
      for(let i = 0; i < points.length; i++){
        const raw = points[i][s.key];
        if(raw === null || raw === undefined || !Number.isFinite(Number(raw))){ started = false; continue; }
        const x = xOf(i), y = yOf(Number(raw));
        d += (started ? " L" : "M") + x.toFixed(1) + " " + y.toFixed(1);
        started = true;
      }
      if(d){
        svg.appendChild(svgEl("path", { d, fill: "none", stroke: s.color, "stroke-width": s.width || 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
      }
    }

    const step = Math.max(1, Math.floor((points.length - 1) / 4));
    for(let i = 0; i < points.length; i += step){
      const t = svgEl("text", { x: xOf(i), y: H - 6, "text-anchor": i === 0 ? "start" : "middle", fill: "#64748b", "font-size": 10 });
      t.textContent = points[i].label || "";
      svg.appendChild(t);
    }
    if(points.length > 1){
      const last = points.length - 1;
      const t = svgEl("text", { x: xOf(last), y: H - 6, "text-anchor": "end", fill: "#64748b", "font-size": 10 });
      t.textContent = points[last].label || "";
      svg.appendChild(t);
    }

    card.appendChild(svg);
    const leg = el("div", { style: "display:flex;gap:12px;flex-wrap:wrap;margin-top:4px;font-size:11.5px;color:#64748b;" });
    for(const s of series){
      const item = el("span", { style: "display:inline-flex;align-items:center;gap:5px;" });
      item.appendChild(el("span", { style: "width:10px;height:3px;border-radius:2px;display:inline-block;background:" + s.color }));
      item.appendChild(document.createTextNode(s.name));
      leg.appendChild(item);
    }
    card.appendChild(leg);
    container.appendChild(card);
  }

  function renderBarChart(container, title, note, points, key, color, unitFn){
    const card = el("div", { class: "card" });
    const head = el("div", { class: "chart-head" });
    head.appendChild(el("div", { class: "chart-title" }, title));
    head.appendChild(el("div", { class: "chart-note" }, note));
    card.appendChild(head);

    if(!points.length){
      card.appendChild(el("div", { class: "empty" }, "暂无数据"));
      container.appendChild(card);
      return;
    }

    // 点数过多时（如 7d 2016 点）自动合并为 <= 60 根柱，避免 SVG 节点重叠与移动端卡顿
    let bars = points;
    if(points.length > 96){
      const groupSize = Math.ceil(points.length / 60);
      bars = [];
      for(let i = 0; i < points.length; i += groupSize){
        const slice = points.slice(i, i + groupSize);
        let sum = 0, cnt = 0;
        for(const p of slice){ const n = Number(p[key]); if(Number.isFinite(n)){ sum += n; cnt++; } }
        const val = key.endsWith("_avg") ? (cnt ? sum / cnt : 0) : sum;
        bars.push({ label: slice[0].label || "", [key]: val });
      }
    }

    const W = 480, H = 175, PL = 46, PR = 12, PT = 14, PB = 26;
    const pw = W - PL - PR, ph = H - PT - PB;
    let maxVal = 0;
    for(const p of bars){
      const v = Number(p[key] || 0);
      if(v > maxVal) maxVal = v;
    }
    maxVal = maxVal > 0 ? maxVal * 1.15 : 1;

    const svg = svgEl("svg", { class: "plot", viewBox: "0 0 " + W + " " + H });
    for(let i = 0; i <= 3; i++){
      const y = PT + ph - (ph * i / 3);
      svg.appendChild(svgEl("line", { x1: PL, y1: y, x2: W - PR, y2: y, stroke: "#e2e8f0", "stroke-width": 1 }));
      const lbl = svgEl("text", { x: PL - 6, y: y + 4, "text-anchor": "end", fill: "#64748b", "font-size": 10 });
      lbl.textContent = unitFn(maxVal * i / 3);
      svg.appendChild(lbl);
    }

    const bw = pw / bars.length;
    const rectW = Math.max(2, bw * 0.7);
    for(let i = 0; i < bars.length; i++){
      const v = Math.max(0, Number(bars[i][key] || 0));
      const bh = (v / maxVal) * ph;
      const x = PL + i * bw + (bw - rectW) / 2;
      const y = PT + ph - bh;
      const rect = svgEl("rect", { x: x.toFixed(1), y: y.toFixed(1), width: rectW.toFixed(1), height: Math.max(0.5, bh).toFixed(1), rx: 2, fill: color });
      const ttl = svgEl("title");
      ttl.textContent = (bars[i].label || "") + ": " + unitFn(v);
      rect.appendChild(ttl);
      svg.appendChild(rect);
    }

    const step = Math.max(1, Math.ceil(bars.length / 5));
    for(let i = 0; i < bars.length; i += step){
      const x = PL + i * bw + bw / 2;
      const t = svgEl("text", { x: x.toFixed(1), y: H - 6, "text-anchor": "middle", fill: "#64748b", "font-size": 10 });
      t.textContent = bars[i].label || "";
      svg.appendChild(t);
    }

    card.appendChild(svg);
    container.appendChild(card);
  }

  function renderServers(servers){
    const list = document.getElementById("srvList");
    const sel = document.getElementById("serverSel");
    list.textContent = "";
    sel.textContent = "";

    for(const s of servers){
      const opt = el("option", { value: s.server_id }, s.display_name + " (" + s.server_id + ")");
      if(s.server_id === state.serverId) opt.selected = true;
      sel.appendChild(opt);

      const card = el("div", { class: "card srv-card" + (s.server_id === state.serverId ? " sel" : "") });
      card.addEventListener("click", () => { state.serverId = s.server_id; loadMetrics(); renderServers(state.servers); });
      const top = el("div", { class: "srv-top" });
      top.appendChild(el("strong", {}, s.display_name));
      top.appendChild(el("span", { class: "badge " + (s.offline ? "bad" : "ok") }, s.offline ? "失联" : "在线"));
      card.appendChild(top);
      const sp = s.snapshot || {};
      const lines = [
        "CPU " + fmtNum(sp.cpu_pct, "%") + (sp.cpu_max_pct != null ? " (峰 " + fmtNum(sp.cpu_max_pct, "%") + ")" : "") + " · IOwait " + fmtNum(sp.iowait_pct, "%") + " · 内存剩 " + (sp.mem_avail_mb != null ? Math.round(sp.mem_avail_mb) + (sp.mem_avail_min_mb != null ? "(低" + Math.round(sp.mem_avail_min_mb) + ")" : "") + " MiB" : "-") + " · 盘 " + fmtNum(sp.disk_used_pct, "%") + (sp.inode_used_pct != null ? " (inode " + fmtNum(sp.inode_used_pct, "%") + ")" : ""),
        "本月出站 " + fmtNum(sp.monthly_tx_gb, " GiB", 2) + " / " + (sp.monthly_tx_free_gb || 100) + " GiB · 在线率 " + fmtNum(s.today_sla_pct, "%"),
        "FD " + fmtNum(sp.fd_used_pct, "%") + " · TCP E/TW/L " + (sp.tcp_estab != null ? sp.tcp_estab + "/" + (sp.tcp_tw || 0) + "/" + (sp.tcp_listen || 0) : "-") + (sp.failed_units && sp.failed_units.length ? " · 异常单元 " + sp.failed_units.length : "") + (sp.reboot_required ? " · 待重启" : "") + (sp.disk_read_only ? " · 根盘只读!" : ""),
        "最后上报 " + (s.last_seen_utc8 || "-")
      ];
      for(const ln of lines){ card.appendChild(el("div", { class: "srv-meta" }, ln)); }
      list.appendChild(card);
    }
    if(!servers.length){
      list.appendChild(el("div", { class: "card empty" }, "尚无服务器数据，等待 agent 首次上报。"));
    }
  }

  function renderMetrics(data){
    const kpi = document.getElementById("kpiGrid");
    const charts = document.getElementById("chartsArea");
    const wrap = document.getElementById("tableWrap");
    kpi.textContent = "";
    charts.textContent = "";
    wrap.textContent = "";

    const sum = data.summary || {};
    const kpis = [
      ["平均 / 峰值 CPU", fmtNum(sum.cpu_avg, "%") + " / " + fmtNum(sum.cpu_max, "%"), "Steal 峰值 " + fmtNum(sum.steal_max, "%")],
      ["最低可用内存", sum.mem_avail_min != null ? Math.round(sum.mem_avail_min) + " MiB" : "-", "平均占用 " + fmtNum(sum.mem_used_avg, "%")],
      ["根盘峰值", fmtNum(sum.disk_max, "%"), "区间样本 " + (sum.samples || 0)],
      ["区间出站流量", fmtGb(sum.tx_bytes), "入站 " + fmtGb(sum.rx_bytes)],
      ["在线率 SLA", fmtNum(sum.sla_pct, "%", 2), "告警 " + (sum.alert_count || 0) + " 次 · 重启 " + (sum.reboot_count || 0) + " 次"]
    ];
    for(const [lbl, val, sub] of kpis){
      const c = el("div", { class: "card" });
      c.appendChild(el("div", { class: "kpi-label" }, lbl));
      c.appendChild(el("div", { class: "kpi-val" }, val));
      c.appendChild(el("div", { class: "kpi-sub" }, sub));
      kpi.appendChild(c);
    }

    const pts = data.points || [];
    const isRollup = state.range === "weekly" || state.range === "monthly";
    document.getElementById("tableTitle").textContent = isRollup ? (state.range === "weekly" ? "按周汇总（近 35 天）" : "按月汇总（近 35 天）") : "区间采样明细";
    document.getElementById("tableNote").textContent = "共 " + pts.length + " 条";

    if(isRollup){
      renderBarChart(charts, "出站流量汇总", "按周期累计", pts, "tx_gb", "#2563eb", (v) => Number(v).toFixed(2) + "G");
      renderBarChart(charts, "平均 / 峰值 CPU (%)", "柱体为平均", pts, "cpu_avg", "#059669", (v) => Number(v).toFixed(0) + "%");
    } else {
      renderLineChart(charts, "CPU / Steal (%)", "均值与峰值", pts, [
        { key: "cpu_avg", name: "CPU 均值", color: "#2563eb" },
        { key: "cpu_max", name: "CPU 峰值", color: "#93c5fd", width: 1.5 },
        { key: "steal_max", name: "Steal 峰值", color: "#d97706", width: 1.5 }
      ], "%", 100);
      renderLineChart(charts, "可用内存 (MiB)", "窗口最低值", pts, [
        { key: "mem_avail_min", name: "最低可用 MiB", color: "#059669" }
      ], "M");
      renderLineChart(charts, "根盘使用率 (%)", "窗口峰值", pts, [
        { key: "disk_max", name: "根盘峰值", color: "#7c3aed" }
      ], "%", 100);
      renderBarChart(charts, "出站流量", "每窗口增量", pts, "tx_mb", "#0ea5e9", (v) => v >= 1024 ? (v / 1024).toFixed(1) + "G" : Math.round(v) + "M");
    }

    if(!pts.length){
      wrap.appendChild(el("div", { class: "empty" }, "暂无记录"));
      return;
    }
    const tbl = el("table");
    const thead = el("thead");
    const htr = el("tr");
    const cols = isRollup
      ? ["周期", "在线率", "CPU均值", "CPU峰值", "最低内存", "盘峰值", "出站流量", "告警/重启"]
      : ["时间 (UTC+8)", "样本", "CPU均值", "CPU峰值", "最低内存", "盘峰值", "出站增量"];
    for(const c of cols) htr.appendChild(el("th", {}, c));
    thead.appendChild(htr);
    tbl.appendChild(thead);

    const tbody = el("tbody");
    const show = pts.slice(-30).reverse();
    for(const p of show){
      const tr = el("tr");
      if(isRollup){
        tr.appendChild(el("td", {}, p.full_label || p.label));
        tr.appendChild(el("td", {}, fmtNum(p.sla_pct, "%", 2)));
        tr.appendChild(el("td", {}, fmtNum(p.cpu_avg, "%")));
        tr.appendChild(el("td", {}, fmtNum(p.cpu_max, "%")));
        tr.appendChild(el("td", {}, p.mem_avail_min != null ? Math.round(p.mem_avail_min) + " MiB" : "-"));
        tr.appendChild(el("td", {}, fmtNum(p.disk_max, "%")));
        tr.appendChild(el("td", {}, fmtGb(p.tx_bytes)));
        tr.appendChild(el("td", {}, (p.alert_count || 0) + " / " + (p.reboot_count || 0)));
      } else {
        tr.appendChild(el("td", {}, p.full_label || p.label));
        tr.appendChild(el("td", {}, p.samples || 0));
        tr.appendChild(el("td", {}, fmtNum(p.cpu_avg, "%")));
        tr.appendChild(el("td", {}, fmtNum(p.cpu_max, "%")));
        tr.appendChild(el("td", {}, p.mem_avail_min != null ? Math.round(p.mem_avail_min) + " MiB" : "-"));
        tr.appendChild(el("td", {}, fmtNum(p.disk_max, "%")));
        tr.appendChild(el("td", {}, fmtGb(p.tx_bytes)));
      }
      tbody.appendChild(tr);
    }
    tbl.appendChild(tbody);
    wrap.appendChild(tbl);
  }

  async function loadOverview(){
    const r = await fetch("/api/overview");
    if(r.status === 401){ location.reload(); return; }
    const data = await r.json();
    state.servers = data.servers || [];
    if(!state.serverId && state.servers.length) state.serverId = state.servers[0].server_id;
    document.getElementById("updatedAt").textContent = "更新于 " + (data.time_utc8 || "-");
    renderServers(state.servers);
  }

  async function loadMetrics(){
    if(!state.serverId) return;
    const r = await fetch("/api/metrics?server=" + encodeURIComponent(state.serverId) + "&range=" + encodeURIComponent(state.range));
    if(r.status === 401){ location.reload(); return; }
    renderMetrics(await r.json());
  }

  async function refreshAll(){
    await loadOverview();
    await loadMetrics();
  }

  document.getElementById("serverSel").addEventListener("change", (e) => {
    state.serverId = e.target.value;
    renderServers(state.servers);
    loadMetrics();
  });
  document.getElementById("refreshBtn").addEventListener("click", refreshAll);
  for(const btn of document.querySelectorAll("#rangeTabs button")){
    btn.addEventListener("click", () => {
      for(const b of document.querySelectorAll("#rangeTabs button")) b.classList.remove("active");
      btn.classList.add("active");
      state.range = btn.getAttribute("data-range");
      loadMetrics();
    });
  }

  refreshAll();
})();
</script>
</body>
</html>`;
}
