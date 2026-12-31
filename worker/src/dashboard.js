/**
 * Cloudflare Worker 托管的极简响应式 SVG 图表看板（零外部 CDN 依赖，桌面与移动端友好）
 *
 * 设计要点（借鉴 Beszel / Grafana 轻量交互）：
 *  - 所有动态数据一律通过 textContent / DOM API 渲染，彻底防 XSS；
 *  - 纯内联 SVG 折线图（含渐变面积填充）与柱状图，不依赖外网 CDN；
 *  - 鼠标悬停 / 触屏滑动十字准星 + 吸附圆点 + 浮动数值提示框；
 *  - 图表点击「放大」弹出宽屏模态框，支持 ESC / 遮罩关闭与完整交互；
 *  - 图例点击显隐单条曲线；可选 60s 自动刷新（后台标签页自动暂停省配额）；
 *  - 明细表完整分页（15 / 30 / 50 / 100 条每页），不再截断在 30 条。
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
    :root{--bg:#f1f5f9;--card:#fff;--line:#e2e8f0;--ink:#0f172a;--muted:#64748b;--ok:#059669;--ok-bg:#ecfdf5;--bad:#dc2626;--bad-bg:#fef2f2;--warn:#d97706;--blue:#2563eb;--violet:#7c3aed;--sky:#0ea5e9}
    *{box-sizing:border-box}
    body{margin:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;padding:14px;font-variant-numeric:tabular-nums}
    .wrap{max-width:1120px;margin:0 auto}
    header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px}
    .brand{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
    .brand h1{margin:0;font-size:19px;letter-spacing:-.2px}
    .brand span{font-size:12px;color:var(--muted)}
    .actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
    select,button{font-family:inherit;font-size:13px;border:1px solid var(--line);background:#fff;color:var(--ink);border-radius:9px;padding:6px 11px;cursor:pointer;transition:background .15s,border-color .15s}
    select:hover,button:hover:not(:disabled){border-color:#cbd5e1;background:#f8fafc}
    button:disabled{opacity:.42;cursor:not-allowed}
    button.active{background:var(--ink);color:#fff;border-color:var(--ink)}
    .tabs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}
    .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(168px,1fr));gap:10px;margin-bottom:12px}
    .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px}
    .chart-card{position:relative;transition:border-color .15s,box-shadow .15s}
    .chart-card:hover{border-color:#cbd5e1;box-shadow:0 4px 14px rgba(15,23,42,.05)}
    .kpi-label{font-size:12px;color:var(--muted);margin-bottom:4px}
    .kpi-val{font-size:20px;font-weight:700;letter-spacing:-.3px}
    .kpi-sub{font-size:11.5px;color:var(--muted);margin-top:3px}
    .badge{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:700}
    .badge.ok{background:var(--ok-bg);color:var(--ok)}
    .badge.bad{background:var(--bad-bg);color:var(--bad)}
    .dot{width:7px;height:7px;border-radius:50%;display:inline-block}
    .dot.ok{background:var(--ok);box-shadow:0 0 0 3px rgba(5,150,105,.18)}
    .dot.bad{background:var(--bad)}
    .srv-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(275px,1fr));gap:10px;margin-bottom:14px}
    .srv-card{cursor:pointer;transition:border-color .15s,box-shadow .15s}
    .srv-card.sel{border-color:var(--ink);box-shadow:0 0 0 1px var(--ink)}
    .srv-top{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}
    .srv-bars{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:8px}
    .mini-bar-lbl{display:flex;justify-content:space-between;font-size:11px;color:var(--muted);margin-bottom:3px}
    .mini-track{height:6px;background:#e2e8f0;border-radius:999px;overflow:hidden}
    .mini-fill{height:100%;border-radius:999px}
    .srv-meta{font-size:11.8px;color:var(--muted);line-height:1.55}
    .charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:12px;margin-bottom:12px}
    .chart-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px}
    .chart-head-left{display:flex;align-items:baseline;gap:8px;min-width:0;flex-wrap:wrap}
    .chart-title{font-size:14px;font-weight:700}
    .chart-note{font-size:11.5px;color:var(--muted)}
    .zoom-btn{font-size:11.5px;padding:3px 8px;border-radius:7px;color:var(--muted);white-space:nowrap;flex-shrink:0}
    .zoom-btn:hover{color:var(--ink);border-color:#94a3b8;background:#f8fafc}
    .plot-box{position:relative;user-select:none;-webkit-user-select:none;touch-action:pan-y}
    svg.plot{width:100%;height:195px;display:block;overflow:visible;cursor:crosshair}
    .plot-modal svg.plot{height:380px}
    .legend{display:flex;gap:10px;flex-wrap:wrap;margin-top:6px;font-size:11.5px;color:var(--muted)}
    .leg-btn{display:inline-flex;align-items:center;gap:5px;border:0;background:transparent;padding:2px 6px;border-radius:6px;font-size:11.5px;color:var(--muted);cursor:pointer}
    .leg-btn:hover{background:#f1f5f9;color:var(--ink)}
    .leg-btn.off{opacity:.38;text-decoration:line-through}
    .leg-sw{width:11px;height:3px;border-radius:2px;display:inline-block}
    .tooltip{position:fixed;z-index:1200;pointer-events:none;background:rgba(15,23,42,.94);color:#f8fafc;border-radius:10px;padding:8px 10px;font-size:11.8px;line-height:1.5;box-shadow:0 8px 24px rgba(15,23,42,.24);min-width:140px;max-width:260px;display:none}
    .tt-time{font-weight:700;color:#e2e8f0;margin-bottom:3px;border-bottom:1px solid rgba(148,163,184,.25);padding-bottom:3px}
    .tt-row{display:flex;justify-content:space-between;align-items:center;gap:12px}
    .tt-key{display:inline-flex;align-items:center;gap:5px;color:#cbd5e1}
    .tt-dot{width:7px;height:7px;border-radius:50%;display:inline-block;flex-shrink:0}
    .tt-val{font-weight:700;color:#fff}
    .table-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px}
    .table-wrap{overflow-x:auto}
    table{width:100%;border-collapse:collapse;font-size:12.5px}
    th,td{padding:8px 10px;border-bottom:1px solid #eef2f6;text-align:left;white-space:nowrap}
    th{color:var(--muted);font-weight:600;background:#f8fafc}
    tbody tr:hover{background:#f8fafc}
    .pager{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-top:10px;padding-top:8px;border-top:1px solid #eef2f6;font-size:12px;color:var(--muted)}
    .pager-ctrl{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
    .pager button,.pager select{padding:4px 9px;font-size:12px}
    .modal-mask{position:fixed;inset:0;z-index:1000;background:rgba(15,23,42,.52);display:none;align-items:center;justify-content:center;padding:16px}
    .modal-mask.open{display:flex}
    .modal-box{width:100%;max-width:980px;max-height:92vh;overflow:auto;background:#fff;border-radius:16px;padding:18px 20px;box-shadow:0 20px 50px rgba(15,23,42,.28)}
    .modal-head{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:10px}
    .modal-title{font-size:16px;font-weight:700}
    .modal-stats{display:flex;flex-wrap:wrap;gap:14px;font-size:12px;color:var(--muted);margin-bottom:10px;padding:8px 10px;background:#f8fafc;border-radius:10px}
    .empty{padding:28px;text-align:center;color:var(--muted);font-size:13px}
    .tip{font-size:11.5px;color:var(--muted);margin-top:8px;text-align:right}
    @media (max-width:640px){
      .charts{grid-template-columns:1fr}
      .plot-modal svg.plot{height:260px}
      .srv-bars{grid-template-columns:1fr 1fr 1fr}
    }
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
      <select id="autoSel" aria-label="自动刷新间隔">
        <option value="0" selected>自动刷新：关</option>
        <option value="60">自动刷新：60s</option>
      </select>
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
    <div class="table-head">
      <div class="chart-head-left">
        <div class="chart-title" id="tableTitle">区间采样明细</div>
        <div class="chart-note" id="tableNote"></div>
      </div>
      <div class="pager-ctrl">
        <label for="pageSizeSel" style="font-size:12px;color:#64748b">每页</label>
        <select id="pageSizeSel">
          <option value="15" selected>15 条</option>
          <option value="30">30 条</option>
          <option value="50">50 条</option>
          <option value="100">100 条</option>
        </select>
      </div>
    </div>
    <div class="table-wrap" id="tableWrap"></div>
    <div class="pager" id="pagerBar"></div>
  </div>
  <div class="tip">提示：鼠标悬停或触屏拖动图表可查看精确数值 · 点击图例显隐曲线 · 点击「放大」宽屏查看 · ESC 关闭弹窗</div>
</div>

<div class="modal-mask" id="chartModal" role="dialog" aria-modal="true">
  <div class="modal-box">
    <div class="modal-head">
      <div class="chart-head-left">
        <div class="modal-title" id="modalTitle"></div>
        <div class="chart-note" id="modalNote"></div>
      </div>
      <button type="button" id="modalCloseBtn">关闭 (ESC)</button>
    </div>
    <div class="modal-stats" id="modalStats"></div>
    <div class="plot-modal" id="modalChartArea"></div>
  </div>
</div>

<div class="tooltip" id="chartTooltip"></div>

<script>
(function(){
  const SVG_NS = "http://www.w3.org/2000/svg";
  let state = { servers: [], serverId: "", range: "24h", rows: [], isRollup: false, page: 1, pageSize: 15, autoTimer: null, chartSeq: 0 };
  const tooltipEl = document.getElementById("chartTooltip");
  const modalEl = document.getElementById("chartModal");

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
    const b = Number(bytes || 0);
    const gb = b / (1024 ** 3);
    return gb >= 1 ? gb.toFixed(2) + " GiB" : (b / (1024 ** 2)).toFixed(1) + " MiB";
  }
  function fmtNum(v, unit, d){
    if(v === null || v === undefined || Number.isNaN(Number(v))) return "-";
    return Number(v).toFixed(d === undefined ? 1 : d) + (unit || "");
  }
  function pctColor(p){
    const n = Number(p || 0);
    if(n >= 90) return "#dc2626";
    if(n >= 75) return "#d97706";
    return "#059669";
  }
  function showTip(clientX, clientY, title, items){
    tooltipEl.textContent = "";
    tooltipEl.appendChild(el("div", { class: "tt-time" }, title));
    for(const it of items){
      const row = el("div", { class: "tt-row" });
      const key = el("span", { class: "tt-key" });
      key.appendChild(el("span", { class: "tt-dot", style: "background:" + it.color }));
      key.appendChild(document.createTextNode(it.name));
      row.appendChild(key);
      row.appendChild(el("span", { class: "tt-val" }, it.value));
      tooltipEl.appendChild(row);
    }
    tooltipEl.style.display = "block";
    const tw = tooltipEl.offsetWidth || 160;
    const th = tooltipEl.offsetHeight || 64;
    let left = clientX + 14;
    let top = clientY - th - 12;
    if(left + tw > window.innerWidth - 10) left = clientX - tw - 14;
    if(left < 8) left = 8;
    if(top < 8) top = clientY + 14;
    tooltipEl.style.left = left + "px";
    tooltipEl.style.top = top + "px";
  }
  function hideTip(){ tooltipEl.style.display = "none"; }

  function calcStats(points, key){
    let min = null, max = null, sum = 0, cnt = 0;
    for(const p of points){
      const v = Number(p[key]);
      if(p[key] !== null && p[key] !== undefined && Number.isFinite(v)){
        if(min === null || v < min) min = v;
        if(max === null || v > max) max = v;
        sum += v; cnt++;
      }
    }
    return { min, max, avg: cnt ? sum / cnt : null, sum, cnt };
  }

  function openModal(spec){
    document.getElementById("modalTitle").textContent = spec.title;
    document.getElementById("modalNote").textContent = spec.note + " · 共 " + spec.points.length + " 个窗口";
    const statsEl = document.getElementById("modalStats");
    statsEl.textContent = "";
    if(spec.type === "line"){
      for(const s of spec.series){
        const st = calcStats(spec.points, s.key);
        const span = el("span", { style: "display:inline-flex;align-items:center;gap:5px" });
        span.appendChild(el("span", { class: "tt-dot", style: "background:" + s.color }));
        span.appendChild(document.createTextNode(s.name + "：最小 " + fmtNum(st.min, spec.yUnit) + " / 均值 " + fmtNum(st.avg, spec.yUnit) + " / 最大 " + fmtNum(st.max, spec.yUnit)));
        statsEl.appendChild(span);
      }
    } else {
      const st = calcStats(spec.points, spec.key);
      statsEl.appendChild(el("span", {}, "最小 " + spec.unitFn(st.min || 0)));
      statsEl.appendChild(el("span", {}, "均值 " + spec.unitFn(st.avg || 0)));
      statsEl.appendChild(el("span", {}, "峰值 " + spec.unitFn(st.max || 0)));
      if(!spec.key.endsWith("_avg")) statsEl.appendChild(el("span", {}, "累计 " + spec.unitFn(st.sum || 0)));
    }
    const area = document.getElementById("modalChartArea");
    area.textContent = "";
    if(spec.type === "line") buildLineChart(area, spec, true);
    else buildBarChart(area, spec, true);
    modalEl.classList.add("open");
    document.body.style.overflow = "hidden";
  }

  function closeModal(){
    modalEl.classList.remove("open");
    document.body.style.overflow = "";
    hideTip();
  }

  function buildLineChart(container, spec, expanded){
    const { title, note, points, series, yUnit, yFixedMax } = spec;
    const card = expanded ? el("div") : el("div", { class: "card chart-card" });
    if(!expanded){
      const head = el("div", { class: "chart-head" });
      const left = el("div", { class: "chart-head-left" });
      left.appendChild(el("div", { class: "chart-title" }, title));
      left.appendChild(el("div", { class: "chart-note" }, note));
      head.appendChild(left);
      if(points.length){
        const zbtn = el("button", { type: "button", class: "zoom-btn" }, "放大 ↗");
        zbtn.addEventListener("click", () => openModal(spec));
        head.appendChild(zbtn);
      }
      card.appendChild(head);
    }

    if(!points.length){
      card.appendChild(el("div", { class: "empty" }, "暂无数据，等待采集跨周期入库"));
      container.appendChild(card);
      return;
    }

    const hidden = new Set();
    const plotBox = el("div", { class: "plot-box" });
    const leg = el("div", { class: "legend" });
    const W = expanded ? 860 : 480;
    const H = expanded ? 330 : 185;
    const PL = 46, PR = 14, PT = 14, PB = 28;
    const pw = W - PL - PR, ph = H - PT - PB;
    const gradId = "smGrad" + (++state.chartSeq);

    function draw(){
      plotBox.textContent = "";
      const active = series.filter((s) => !hidden.has(s.key));
      let maxVal = yFixedMax || 0;
      if(!yFixedMax){
        for(const s of active){
          for(const p of points){
            const v = Number(p[s.key]);
            if(Number.isFinite(v) && v > maxVal) maxVal = v;
          }
        }
        maxVal = maxVal > 0 ? maxVal * 1.15 : 10;
      }

      const svg = svgEl("svg", { class: "plot", viewBox: "0 0 " + W + " " + H });
      const defs = svgEl("defs");
      if(active.length){
        const grad = svgEl("linearGradient", { id: gradId, x1: "0", y1: "0", x2: "0", y2: "1" });
        grad.appendChild(svgEl("stop", { offset: "0%", "stop-color": active[0].color, "stop-opacity": "0.16" }));
        grad.appendChild(svgEl("stop", { offset: "100%", "stop-color": active[0].color, "stop-opacity": "0.01" }));
        defs.appendChild(grad);
      }
      svg.appendChild(defs);

      const gridLines = expanded ? 5 : 4;
      for(let i = 0; i <= gridLines; i++){
        const y = PT + ph - (ph * i / gridLines);
        const val = (maxVal * i / gridLines);
        svg.appendChild(svgEl("line", { x1: PL, y1: y, x2: W - PR, y2: y, stroke: "#e2e8f0", "stroke-width": 1 }));
        const lbl = svgEl("text", { x: PL - 6, y: y + 4, "text-anchor": "end", fill: "#64748b", "font-size": expanded ? 11 : 10 });
        lbl.textContent = (val >= 100 ? Math.round(val) : Number(val.toFixed(1))) + (yUnit || "");
        svg.appendChild(lbl);
      }

      const xOf = (i) => points.length <= 1 ? PL + pw / 2 : PL + (pw * i / (points.length - 1));
      const yOf = (v) => PT + ph - Math.max(0, Math.min(1, v / maxVal)) * ph;

      active.forEach((s, si) => {
        let d = "", area = "", started = false, firstX = 0, lastX = 0;
        for(let i = 0; i < points.length; i++){
          const raw = points[i][s.key];
          if(raw === null || raw === undefined || !Number.isFinite(Number(raw))){ started = false; continue; }
          const x = xOf(i), y = yOf(Number(raw));
          if(!started){
            d += "M" + x.toFixed(1) + " " + y.toFixed(1);
            if(si === 0) { firstX = x; area += "M" + x.toFixed(1) + " " + (PT + ph) + " L" + x.toFixed(1) + " " + y.toFixed(1); }
            started = true;
          } else {
            d += " L" + x.toFixed(1) + " " + y.toFixed(1);
            if(si === 0) area += " L" + x.toFixed(1) + " " + y.toFixed(1);
          }
          lastX = x;
        }
        if(si === 0 && area){
          area += " L" + lastX.toFixed(1) + " " + (PT + ph) + " Z";
          svg.appendChild(svgEl("path", { d: area, fill: "url(#" + gradId + ")" }));
        }
        if(d){
          svg.appendChild(svgEl("path", { d, fill: "none", stroke: s.color, "stroke-width": s.width || (expanded ? 2.2 : 2), "stroke-linejoin": "round", "stroke-linecap": "round" }));
        }
      });

      const ticks = expanded ? 7 : 4;
      const step = Math.max(1, Math.floor((points.length - 1) / ticks));
      for(let i = 0; i < points.length; i += step){
        const t = svgEl("text", { x: xOf(i), y: H - 6, "text-anchor": i === 0 ? "start" : "middle", fill: "#64748b", "font-size": expanded ? 11 : 10 });
        t.textContent = points[i].label || "";
        svg.appendChild(t);
      }
      if(points.length > 1){
        const last = points.length - 1;
        const t = svgEl("text", { x: xOf(last), y: H - 6, "text-anchor": "end", fill: "#64748b", "font-size": expanded ? 11 : 10 });
        t.textContent = points[last].label || "";
        svg.appendChild(t);
      }

      // 十字准星与吸附圆点
      const cross = svgEl("line", { x1: 0, y1: PT, x2: 0, y2: PT + ph, stroke: "#64748b", "stroke-width": 1, "stroke-dasharray": "3,3", opacity: "0" });
      svg.appendChild(cross);
      const dots = active.map((s) => {
        const c = svgEl("circle", { r: expanded ? 4.5 : 3.8, fill: s.color, stroke: "#fff", "stroke-width": 1.6, opacity: "0" });
        svg.appendChild(c);
        return { s, c };
      });

      const overlay = svgEl("rect", { x: PL, y: PT, width: pw, height: ph, fill: "transparent" });
      function onMove(clientX, clientY){
        const rect = svg.getBoundingClientRect();
        const px = ((clientX - rect.left) / rect.width) * W;
        let idx = points.length <= 1 ? 0 : Math.round(((px - PL) / pw) * (points.length - 1));
        idx = Math.max(0, Math.min(points.length - 1, idx));
        const cx = xOf(idx);
        cross.setAttribute("x1", cx.toFixed(1));
        cross.setAttribute("x2", cx.toFixed(1));
        cross.setAttribute("opacity", "0.75");
        const p = points[idx];
        const items = [];
        for(const d of dots){
          const v = p[d.s.key];
          if(v !== null && v !== undefined && Number.isFinite(Number(v))){
            d.c.setAttribute("cx", cx.toFixed(1));
            d.c.setAttribute("cy", yOf(Number(v)).toFixed(1));
            d.c.setAttribute("opacity", "1");
            items.push({ name: d.s.name, color: d.s.color, value: fmtNum(v, yUnit) });
          } else {
            d.c.setAttribute("opacity", "0");
          }
        }
        const tTitle = (p.full_label || p.label || "-") + (p.samples != null ? "（" + p.samples + " 样本）" : "");
        showTip(clientX, clientY, tTitle, items.length ? items : [{ name: "无数据", color: "#94a3b8", value: "-" }]);
      }
      function onLeave(){
        cross.setAttribute("opacity", "0");
        for(const d of dots) d.c.setAttribute("opacity", "0");
        hideTip();
      }
      overlay.addEventListener("pointermove", (e) => onMove(e.clientX, e.clientY));
      overlay.addEventListener("pointerdown", (e) => onMove(e.clientX, e.clientY));
      overlay.addEventListener("pointerleave", onLeave);
      svg.appendChild(overlay);
      plotBox.appendChild(svg);
    }

    for(const s of series){
      const btn = el("button", { type: "button", class: "leg-btn" });
      btn.appendChild(el("span", { class: "leg-sw", style: "background:" + s.color }));
      btn.appendChild(document.createTextNode(s.name));
      btn.addEventListener("click", () => {
        if(hidden.has(s.key)) hidden.delete(s.key);
        else if(hidden.size < series.length - 1) hidden.add(s.key);
        btn.classList.toggle("off", hidden.has(s.key));
        draw();
      });
      leg.appendChild(btn);
    }

    draw();
    card.appendChild(plotBox);
    card.appendChild(leg);
    container.appendChild(card);
  }

  function buildBarChart(container, spec, expanded){
    const { title, note, points, key, color, unitFn } = spec;
    const card = expanded ? el("div") : el("div", { class: "card chart-card" });
    if(!expanded){
      const head = el("div", { class: "chart-head" });
      const left = el("div", { class: "chart-head-left" });
      left.appendChild(el("div", { class: "chart-title" }, title));
      left.appendChild(el("div", { class: "chart-note" }, note));
      head.appendChild(left);
      if(points.length){
        const zbtn = el("button", { type: "button", class: "zoom-btn" }, "放大 ↗");
        zbtn.addEventListener("click", () => openModal(spec));
        head.appendChild(zbtn);
      }
      card.appendChild(head);
    }

    if(!points.length){
      card.appendChild(el("div", { class: "empty" }, "暂无数据"));
      container.appendChild(card);
      return;
    }

    let bars = points;
    const maxBars = expanded ? 80 : 56;
    if(points.length > maxBars){
      const g = Math.ceil(points.length / maxBars);
      bars = [];
      for(let i = 0; i < points.length; i += g){
        const slice = points.slice(i, i + g);
        let sum = 0, cnt = 0;
        for(const p of slice){ const n = Number(p[key]); if(Number.isFinite(n)){ sum += n; cnt++; } }
        bars.push({
          label: slice[0].label || "",
          full_label: (slice[0].full_label || slice[0].label || "") + (slice.length > 1 ? " ~ " + (slice[slice.length - 1].label || "") : ""),
          [key]: key.endsWith("_avg") ? (cnt ? sum / cnt : 0) : sum,
        });
      }
    }

    const W = expanded ? 860 : 480;
    const H = expanded ? 330 : 185;
    const PL = 48, PR = 14, PT = 14, PB = 28;
    const pw = W - PL - PR, ph = H - PT - PB;
    let maxVal = 0;
    for(const p of bars){ const v = Number(p[key] || 0); if(v > maxVal) maxVal = v; }
    maxVal = maxVal > 0 ? maxVal * 1.15 : 1;

    const svg = svgEl("svg", { class: "plot", viewBox: "0 0 " + W + " " + H });
    const gl = expanded ? 5 : 3;
    for(let i = 0; i <= gl; i++){
      const y = PT + ph - (ph * i / gl);
      svg.appendChild(svgEl("line", { x1: PL, y1: y, x2: W - PR, y2: y, stroke: "#e2e8f0", "stroke-width": 1 }));
      const lbl = svgEl("text", { x: PL - 6, y: y + 4, "text-anchor": "end", fill: "#64748b", "font-size": expanded ? 11 : 10 });
      lbl.textContent = unitFn(maxVal * i / gl);
      svg.appendChild(lbl);
    }

    const bw = pw / bars.length;
    const rectW = Math.max(2.5, bw * 0.72);
    const rects = [];
    for(let i = 0; i < bars.length; i++){
      const v = Math.max(0, Number(bars[i][key] || 0));
      const bh = (v / maxVal) * ph;
      const x = PL + i * bw + (bw - rectW) / 2;
      const y = PT + ph - bh;
      const r = svgEl("rect", { x: x.toFixed(1), y: y.toFixed(1), width: rectW.toFixed(1), height: Math.max(1, bh).toFixed(1), rx: 2, fill: color });
      svg.appendChild(r);
      rects.push({ r, b: bars[i], v });
    }

    const ticks = expanded ? 8 : 5;
    const step = Math.max(1, Math.ceil(bars.length / ticks));
    for(let i = 0; i < bars.length; i += step){
      const t = svgEl("text", { x: (PL + i * bw + bw / 2).toFixed(1), y: H - 6, "text-anchor": "middle", fill: "#64748b", "font-size": expanded ? 11 : 10 });
      t.textContent = bars[i].label || "";
      svg.appendChild(t);
    }

    let prevIdx = -1;
    const overlay = svgEl("rect", { x: PL, y: PT, width: pw, height: ph, fill: "transparent" });
    function onMove(clientX, clientY){
      const rect = svg.getBoundingClientRect();
      const px = ((clientX - rect.left) / rect.width) * W;
      const idx = Math.max(0, Math.min(bars.length - 1, Math.floor((px - PL) / bw)));
      if(prevIdx >= 0 && prevIdx !== idx) rects[prevIdx].r.setAttribute("fill", color);
      rects[idx].r.setAttribute("fill", "#0f172a");
      prevIdx = idx;
      const it = rects[idx];
      showTip(clientX, clientY, it.b.full_label || it.b.label || "-", [{ name: title, color, value: unitFn(it.v) }]);
    }
    function onLeave(){
      if(prevIdx >= 0) rects[prevIdx].r.setAttribute("fill", color);
      prevIdx = -1;
      hideTip();
    }
    overlay.addEventListener("pointermove", (e) => onMove(e.clientX, e.clientY));
    overlay.addEventListener("pointerdown", (e) => onMove(e.clientX, e.clientY));
    overlay.addEventListener("pointerleave", onLeave);
    svg.appendChild(overlay);

    const plotBox = el("div", { class: "plot-box" });
    plotBox.appendChild(svg);
    card.appendChild(plotBox);
    container.appendChild(card);
  }

  function addMiniBar(parent, label, valText, pct){
    const box = el("div");
    const row = el("div", { class: "mini-bar-lbl" });
    row.appendChild(el("span", {}, label));
    row.appendChild(el("strong", { style: "color:#0f172a" }, valText));
    const track = el("div", { class: "mini-track" });
    const w = Math.max(0, Math.min(100, Number(pct || 0)));
    track.appendChild(el("div", { class: "mini-fill", style: "width:" + w.toFixed(1) + "%;background:" + pctColor(w) }));
    box.appendChild(row);
    box.appendChild(track);
    parent.appendChild(box);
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
      card.addEventListener("click", () => { state.serverId = s.server_id; state.page = 1; loadMetrics(); renderServers(state.servers); });
      const top = el("div", { class: "srv-top" });
      top.appendChild(el("strong", {}, s.display_name));
      const badge = el("span", { class: "badge " + (s.offline ? "bad" : "ok") });
      badge.appendChild(el("span", { class: "dot " + (s.offline ? "bad" : "ok") }));
      badge.appendChild(document.createTextNode(s.offline ? "失联" : "在线"));
      top.appendChild(badge);
      card.appendChild(top);

      const sp = s.snapshot || {};
      const bars = el("div", { class: "srv-bars" });
      addMiniBar(bars, "CPU", fmtNum(sp.cpu_pct, "%", 0), sp.cpu_pct);
      addMiniBar(bars, "内存", fmtNum(sp.mem_used_pct, "%", 0), sp.mem_used_pct);
      addMiniBar(bars, "根盘", fmtNum(sp.disk_used_pct, "%", 0), sp.disk_used_pct);
      card.appendChild(bars);

      const lines = [
        "1s峰 " + fmtNum(sp.cpu_max_pct, "%") + " · IOwait " + fmtNum(sp.iowait_pct, "%") + " · 剩 " + (sp.mem_avail_mb != null ? Math.round(sp.mem_avail_mb) + (sp.mem_avail_min_mb != null ? "(低" + Math.round(sp.mem_avail_min_mb) + ")" : "") + " MiB" : "-") + (sp.inode_used_pct != null ? " · inode " + fmtNum(sp.inode_used_pct, "%") : ""),
        "本月出站 " + fmtNum(sp.monthly_tx_gb, " GiB", 2) + " / " + (sp.monthly_tx_free_gb || 100) + " GiB · SLA " + fmtNum(s.today_sla_pct, "%"),
        "FD " + fmtNum(sp.fd_used_pct, "%") + " · TCP " + (sp.tcp_estab != null ? sp.tcp_estab + "/" + (sp.tcp_tw || 0) + "/" + (sp.tcp_listen || 0) : "-") + (sp.failed_units && sp.failed_units.length ? " · 异常单元 " + sp.failed_units.length : "") + (sp.reboot_required ? " · 待重启" : "") + (sp.disk_read_only ? " · 根盘只读!" : ""),
        "最后上报 " + (s.last_seen_utc8 || "-")
      ];
      for(const ln of lines) card.appendChild(el("div", { class: "srv-meta" }, ln));
      list.appendChild(card);
    }
    if(!servers.length) list.appendChild(el("div", { class: "card empty" }, "尚无服务器数据，等待 agent 首次上报。"));
  }

  function renderTable(){
    const wrap = document.getElementById("tableWrap");
    const pager = document.getElementById("pagerBar");
    wrap.textContent = "";
    pager.textContent = "";
    const rows = state.rows;
    const isRollup = state.isRollup;
    document.getElementById("tableTitle").textContent = isRollup ? (state.range === "weekly" ? "按周汇总（近 35 天）" : "按月汇总（近 35 天）") : "区间采样明细";
    document.getElementById("tableNote").textContent = "共 " + rows.length + " 条";

    if(!rows.length){
      wrap.appendChild(el("div", { class: "empty" }, "暂无记录"));
      return;
    }

    const totalPages = Math.max(1, Math.ceil(rows.length / state.pageSize));
    if(state.page > totalPages) state.page = totalPages;
    if(state.page < 1) state.page = 1;
    const start = (state.page - 1) * state.pageSize;
    const pageRows = rows.slice(start, start + state.pageSize);

    const tbl = el("table");
    const thead = el("thead");
    const htr = el("tr");
    const cols = isRollup
      ? ["周期", "在线率", "CPU均值", "CPU峰值", "最低内存", "盘峰值", "出站流量", "告警/重启"]
      : ["时间 (UTC+8)", "样本", "CPU均值", "CPU峰值", "Steal峰", "最低内存", "盘峰值", "出站增量"];
    for(const c of cols) htr.appendChild(el("th", {}, c));
    thead.appendChild(htr);
    tbl.appendChild(thead);

    const tbody = el("tbody");
    for(const p of pageRows){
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
        tr.appendChild(el("td", {}, fmtNum(p.steal_max, "%")));
        tr.appendChild(el("td", {}, p.mem_avail_min != null ? Math.round(p.mem_avail_min) + " MiB" : "-"));
        tr.appendChild(el("td", {}, fmtNum(p.disk_max, "%")));
        tr.appendChild(el("td", {}, fmtGb(p.tx_bytes)));
      }
      tbody.appendChild(tr);
    }
    tbl.appendChild(tbody);
    wrap.appendChild(tbl);

    const info = el("span", {}, "显示第 " + (start + 1) + "–" + (start + pageRows.length) + " 条，共 " + rows.length + " 条");
    const ctrl = el("div", { class: "pager-ctrl" });
    const mkBtn = (label, target, disabled) => {
      const b = el("button", { type: "button" }, label);
      b.disabled = disabled;
      b.addEventListener("click", () => { state.page = target; renderTable(); });
      return b;
    };
    ctrl.appendChild(mkBtn("首页", 1, state.page <= 1));
    ctrl.appendChild(mkBtn("上一页", state.page - 1, state.page <= 1));
    ctrl.appendChild(el("span", { style: "padding:0 4px" }, "第 " + state.page + " / " + totalPages + " 页"));
    ctrl.appendChild(mkBtn("下一页", state.page + 1, state.page >= totalPages));
    ctrl.appendChild(mkBtn("末页", totalPages, state.page >= totalPages));
    pager.appendChild(info);
    pager.appendChild(ctrl);
  }

  function renderMetrics(data){
    const kpi = document.getElementById("kpiGrid");
    const charts = document.getElementById("chartsArea");
    kpi.textContent = "";
    charts.textContent = "";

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
    state.isRollup = state.range === "weekly" || state.range === "monthly";
    state.rows = pts.slice().reverse();

    if(state.isRollup){
      buildBarChart(charts, { type: "bar", title: "出站流量汇总", note: "按周期累计", points: pts, key: "tx_gb", color: "#2563eb", unitFn: (v) => Number(v).toFixed(2) + " GiB" }, false);
      buildBarChart(charts, { type: "bar", title: "平均 CPU (%)", note: "按周期均值", points: pts, key: "cpu_avg", color: "#059669", unitFn: (v) => Number(v).toFixed(1) + "%" }, false);
    } else {
      buildLineChart(charts, { type: "line", title: "CPU / Steal (%)", note: "均值与峰值", points: pts, series: [
        { key: "cpu_avg", name: "CPU 均值", color: "#2563eb" },
        { key: "cpu_max", name: "CPU 峰值", color: "#60a5fa", width: 1.5 },
        { key: "steal_max", name: "Steal 峰值", color: "#d97706", width: 1.5 }
      ], yUnit: "%", yFixedMax: 100 }, false);
      buildLineChart(charts, { type: "line", title: "可用内存 (MiB)", note: "窗口最低值", points: pts, series: [
        { key: "mem_avail_min", name: "最低可用 MiB", color: "#059669" }
      ], yUnit: " MiB" }, false);
      buildLineChart(charts, { type: "line", title: "根盘使用率 (%)", note: "窗口峰值", points: pts, series: [
        { key: "disk_max", name: "根盘峰值", color: "#7c3aed" }
      ], yUnit: "%", yFixedMax: 100 }, false);
      buildBarChart(charts, { type: "bar", title: "出站流量", note: "每窗口增量", points: pts, key: "tx_mb", color: "#0ea5e9", unitFn: (v) => v >= 1024 ? (v / 1024).toFixed(2) + " GiB" : Number(v).toFixed(1) + " MiB" }, false);
    }

    renderTable();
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
    state.page = 1;
    renderServers(state.servers);
    loadMetrics();
  });
  document.getElementById("autoSel").addEventListener("change", (e) => {
    if(state.autoTimer){ clearInterval(state.autoTimer); state.autoTimer = null; }
    const sec = Number(e.target.value || 0);
    if(sec > 0){
      state.autoTimer = setInterval(() => { if(!document.hidden) refreshAll(); }, sec * 1000);
    }
  });
  document.getElementById("pageSizeSel").addEventListener("change", (e) => {
    state.pageSize = Number(e.target.value || 15);
    state.page = 1;
    renderTable();
  });
  document.getElementById("refreshBtn").addEventListener("click", refreshAll);
  document.getElementById("modalCloseBtn").addEventListener("click", closeModal);
  modalEl.addEventListener("click", (e) => { if(e.target === modalEl) closeModal(); });
  document.addEventListener("keydown", (e) => { if(e.key === "Escape" && modalEl.classList.contains("open")) closeModal(); });
  for(const btn of document.querySelectorAll("#rangeTabs button")){
    btn.addEventListener("click", () => {
      for(const b of document.querySelectorAll("#rangeTabs button")) b.classList.remove("active");
      btn.classList.add("active");
      state.range = btn.getAttribute("data-range");
      state.page = 1;
      loadMetrics();
    });
  }

  refreshAll();
})();
</script>
</body>
</html>`;
}
