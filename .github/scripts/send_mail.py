#!/usr/bin/env python3
"""GitHub Actions 中文告警/巡检/周月报邮件渲染与加密 SMTP 发件脚本（纯标准库）。"""

from __future__ import annotations

import argparse
import datetime as dt
import html
import json
import os
import smtplib
import ssl
from email.header import Header
from email.message import EmailMessage
from email.utils import formataddr
from typing import Any

BADGE_STYLES = {
    "crit": ("#dc2626", "#fef2f2", "严重告警"),
    "warn": ("#d97706", "#fffbeb", "警告提醒"),
    "ok": ("#059669", "#ecfdf5", "运行正常"),
    "info": ("#2563eb", "#eff6ff", "通知"),
}


def esc(val: Any) -> str:
    return html.escape(str(val if val is not None else "-"), quote=True)


def _safe_url(url: Any) -> str:
    s = str(url or "").strip()
    return s if s.startswith(("https://", "http://")) else ""


def _card(inner: str) -> str:
    return f'<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:10px 12px;margin:8px 0;">{inner}</div>'


def _bar_table(days: list[dict[str, Any]]) -> str:
    """用纯 HTML/CSS 渲染每日出站流量横向条形图（兼容主流桌面与移动端邮箱客户端）。"""
    if not days:
        return ""
    mx = max((float(d.get("tx_gb") or 0) for d in days), default=0.0) or 1.0
    rows = []
    for d in days[-31:]:
        v = float(d.get("tx_gb") or 0)
        pct = max(2, min(100, int(round(v / mx * 100)))) if v > 0 else 2
        rows.append(
            f'<tr><td style="width:40px;font-size:10px;color:#64748b;padding:1px 4px 1px 0;">{esc(d.get("label") or "")}</td>'
            f'<td style="padding:1px 0;"><div style="background:#e2e8f0;border-radius:3px;height:7px;">'
            f'<div style="background:#2563eb;border-radius:3px;height:7px;width:{pct}%;"></div></div></td>'
            f'<td style="width:52px;font-size:10px;color:#334155;text-align:right;padding:1px 0 1px 4px;">{v:.2f}G</td></tr>'
        )
    return f'<table role="presentation" style="width:100%;border-collapse:collapse;margin-top:8px;">{"".join(rows)}</table>'


def render_metric_grid(snap: dict[str, Any]) -> str:
    """渲染 2x2 核心资源卡片 + 可选月度流量通栏。"""
    if not snap:
        return ""
    cpu_pk = f" / 1s峰 {snap['cpu_max_pct']}%" if snap.get("cpu_max_pct") is not None else ""
    cpu = f"{snap['cpu_pct']}% (Steal {snap.get('steal_pct', 0)}%{cpu_pk})" if snap.get("cpu_pct") is not None else "-"
    mem_lo = f" / 1s低 {round(snap['mem_avail_min_mb'])}" if snap.get("mem_avail_min_mb") is not None else ""
    mem = f"{round(snap['mem_avail_mb'])}{mem_lo} / {round(snap.get('mem_total_mb') or 0)} MiB ({snap.get('mem_used_pct', '-')}%)" if snap.get("mem_avail_mb") is not None else "-"
    disk = f"剩 {snap.get('disk_avail_gb', '-')} GiB ({snap.get('disk_used_pct', '-')}%)" if snap.get("disk_used_pct") is not None else "-"
    cell = lambda k, v: (
        '<td style="width:50%;padding:5px;"><div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:10px 12px;">'
        f'<div style="font-size:11px;color:#64748b;margin-bottom:3px;">{esc(k)}</div>'
        f'<div style="font-size:13.5px;font-weight:700;color:#0f172a;">{esc(v)}</div></div></td>'
    )
    tx_row = ""
    if snap.get("monthly_tx_gb") is not None:
        tx_txt = f"{snap['monthly_tx_gb']} / {snap.get('monthly_tx_free_gb') or 100} GiB"
        tx_row = (
            '<tr><td colspan="2" style="padding:5px;"><div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:9px 12px;'
            f'display:flex;justify-content:space-between;"><span style="font-size:12px;color:#64748b;">本月累计出站流量</span>'
            f'<strong style="font-size:13px;color:#0f172a;">{esc(tx_txt)}</strong></div></td></tr>'
        )
    return (
        '<table role="presentation" style="width:100%;border-collapse:collapse;margin:10px -5px;">'
        f'<tr>{cell("CPU / Steal", cpu)}{cell("可用内存", mem)}</tr>'
        f'<tr>{cell("根盘空间", disk)}{cell("运行时长", snap.get("uptime_text") or "-")}</tr>{tx_row}</table>'
    )


def render_email(payload: dict[str, Any]) -> tuple[str, str, str]:
    """返回 (subject, text_body, html_body)；支持 9 类事件模板。"""
    if not isinstance(payload, dict):
        raise ValueError(f"Expected dict payload, got {type(payload).__name__}")
    kind = str(payload.get("kind") or "test")
    severity = str(payload.get("severity") or ("ok" if kind in ("test", "recovered", "online_recovered") else "warn"))
    fg, bg, badge = BADGE_STYLES.get(severity, BADGE_STYLES["info"])
    time_s = str(payload.get("time_utc8") or dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).strftime("%Y-%m-%d %H:%M:%S"))
    srv = str(payload.get("server_name") or payload.get("server_id") or "服务器")
    dash_url = _safe_url(payload.get("dashboard_url"))
    rows: list[tuple[str, str]] = []
    extra_text: list[str] = []
    extra_html = ""
    snap = payload.get("snapshot") if isinstance(payload.get("snapshot"), dict) else {}

    if kind == "test":
        badge, title, subject = "连通测试", "server-monitor 邮件链路测试成功", "[测试] server-monitor 邮件推送已连通"
        rows = [("状态", "GitHub Actions → QQ 邮箱 SMTP 正常"), ("时间 (UTC+8)", time_s), ("提醒方式", "邮件已投递至收件箱（SMTP_TO）")]
        if str(payload.get("note") or "").strip():
            rows.append(("测试备注", str(payload["note"]).strip()))
    elif kind == "offline":
        dur = str(payload.get("offline_duration") or "")
        badge, title, subject = "失联告警", f"{srv} · 服务器失联", f"[失联告警] {srv} 已离线 {dur}"
        rows = [("离线时长", dur or "-"), ("最后心跳 (UTC+8)", str(payload.get("last_seen_utc8") or "-")), ("检测时间 (UTC+8)", time_s)]
    elif kind == "online_recovered":
        dur = str(payload.get("offline_duration") or "")
        badge, title, subject = "恢复上线", f"{srv} · 已恢复上线", f"[已恢复] {srv} 重新上线（离线 {dur}）"
        rows = [("本次离线时长", dur or "-"), ("恢复时间 (UTC+8)", time_s)]
    elif kind == "recovered":
        items = [x for x in (payload.get("items") or []) if isinstance(x, dict)]
        names = "、".join(str(x.get("title") or "") for x in items) or "监控项"
        badge, title, subject = "告警恢复", f"{srv} · 告警已恢复", f"[已恢复] {srv}: {names[:40]}"
        rows = [(str(x.get("title") or "项目"), "已恢复正常") for x in items]
    elif kind == "quota_capped":
        mx = payload.get("max_per_day", 20)
        badge, title, subject = "熔断静默", f"今日告警推送已达上限（{mx} 条）", f"[熔断保护] server-monitor 今日推送已达 {mx} 条上限"
        rows = [("触发原因", f"单日推送达到硬上限 {mx} 条，静默至明日 00:00 (UTC+8)"), ("保护目的", "防循环耗尽 GitHub 免费额度或触发 QQ 邮箱风控"), ("建议动作", "请尽快登录服务器或看板排查")]
    elif kind in ("digest", "weekly_digest", "monthly_digest"):
        servers = [s for s in (payload.get("servers") or []) if isinstance(s, dict)]
        blocks = []
        if kind == "digest":
            off_n = sum(1 for s in servers if s.get("offline"))
            badge, title = "每日巡检", f"服务器每日巡检汇总（{len(servers)} 台）"
            subject = f"[每日巡检] 共 {len(servers)} 台服务器" + (f" · {off_n} 台失联！" if off_n else " · 全部正常")
            for s in servers:
                sn, sp = s.get("server_name") or s.get("server_id") or "-", s.get("snapshot") if isinstance(s.get("snapshot"), dict) else {}
                td, is_off, last = s.get("today") if isinstance(s.get("today"), dict) else {}, bool(s.get("offline")), s.get("last_seen_utc8") or "-"
                st_h = '<span style="color:#dc2626;font-weight:700;">🔴 失联</span>' if is_off else '<span style="color:#059669;font-weight:700;">🟢 在线</span>'
                tx_p = f" ｜ 月出站 {sp['monthly_tx_gb']}G" if sp.get("monthly_tx_gb") is not None else ""
                line = f"CPU {sp.get('cpu_pct', '-')}% ｜ 内存剩 {round(sp['mem_avail_mb']) if sp.get('mem_avail_mb') is not None else '-'} MiB ｜ 盘 {sp.get('disk_used_pct', '-')}%{tx_p} ｜ 运行 {sp.get('uptime_text', '-')}"
                td_line = f"今日在线率 {td.get('sla_pct', '-')}% ｜ CPU均 {td.get('cpu_avg', '-')}% / 峰 {td.get('cpu_max', '-')}% ｜ 出站 {(td.get('tx_bytes', 0) or 0) / (1024 ** 3):.3f} GiB ｜ 告警 {td.get('alert_count', 0)} / 重启 {td.get('reboot_count', 0)}" if td else ""
                td_html = f'<div style="font-size:11.5px;color:#475569;margin-top:4px;padding-top:4px;border-top:1px dashed #e2e8f0;">{esc(td_line)}</div>' if td_line else ""
                blocks.append(_card(f'<div style="font-size:14px;font-weight:700;color:#0f172a;">{esc(sn)} &nbsp;{st_h}</div><div style="font-size:12.5px;color:#334155;margin-top:4px;">{esc(line)}</div>{td_html}<div style="font-size:11px;color:#64748b;margin-top:3px;">最后上报: {esc(last)}</div>'))
                extra_text.append(f"- {sn} [{'失联' if is_off else '在线'}]: {line}" + (f" | {td_line}" if td_line else "") + f"（最后上报: {last}）")
                dash_url = dash_url or _safe_url(s.get("dashboard_url"))
        else:
            is_m, period = kind == "monthly_digest", str(payload.get("period_label") or "-")
            badge = "月度报告" if is_m else "每周报告"
            title, subject = f"服务器{'月度' if is_m else '每周'}汇总（{period}）", f"[{'月报' if is_m else '周报'}] {period} · {len(servers)} 台服务器汇总"
            for s in servers:
                sn, sm = s.get("server_name") or s.get("server_id") or "-", s.get("summary") if isinstance(s.get("summary"), dict) else {}
                tx_gb, free_gb = float(sm.get("tx_gb") or 0), float(s.get("monthly_tx_free_gb") or 100)
                kpi = f"在线率 {sm.get('sla_pct', '-')}% ｜ CPU均 {sm.get('cpu_avg', '-')}% / 峰 {sm.get('cpu_max', '-')}% ｜ 最低内存 {round(sm['mem_avail_min']) if sm.get('mem_avail_min') is not None else '-'} MiB ｜ 盘峰 {sm.get('disk_max', '-')}%"
                evt = f"出站流量 {f'{tx_gb:.2f} / {free_gb:g} GiB' if is_m else f'{tx_gb:.2f} GiB'} ｜ 告警 {sm.get('alert_count', 0)} 次 ｜ 重启 {sm.get('reboot_count', 0)} 次"
                days = [d for d in (s.get("days") or []) if isinstance(d, dict)]
                blocks.append(_card(f'<div style="font-size:14px;font-weight:700;color:#0f172a;">{esc(sn)}</div><div style="font-size:12px;color:#334155;margin-top:4px;">{esc(kpi)}</div><div style="font-size:12px;color:#0f172a;font-weight:600;margin-top:3px;">{esc(evt)}</div>{_bar_table(days)}'))
                extra_text.append(f"- {sn}: {kpi} | {evt}")
                dash_url = dash_url or _safe_url(s.get("dashboard_url"))
        extra_html, snap = "".join(blocks), {}
    else:
        items = [x for x in (payload.get("items") or []) if isinstance(x, dict)]
        tag = "严重告警" if severity == "crit" else "警告"
        first = str(items[0].get("title")) if items else "阈值告警"
        title = f"{srv} · {tag}"
        subject = f"[{tag}] {srv}: {first}" + (f" (+{len(items) - 1})" if len(items) > 1 else "")
        rows = [(str(x.get("title") or "告警"), str(x.get("detail") or "")) for x in items]

    for k, label, sep in (("containers", "容器", " / "), ("certs", "TLS 证书", " ｜ "), ("probes", "探活", " ｜ "), ("failed_units", "异常单元", "、"), ("top_procs", "Top 进程", " / ")):
        if snap.get(k):
            rows.append((label, sep.join(str(x) for x in snap[k])))
    sys_parts = [
        *([] if snap.get("iowait_pct") is None else [f"IOwait {snap['iowait_pct']}%"]),
        *([] if snap.get("inode_used_pct") is None else [f"inode {snap['inode_used_pct']}%"]),
        *([] if snap.get("fd_used_pct") is None else [f"FD {snap['fd_used_pct']}%"]),
        *([] if snap.get("tcp_estab") is None else [f"TCP {snap['tcp_estab']}/{snap.get('tcp_tw', 0)}/{snap.get('tcp_listen', 0)}"]),
        *(["根盘只读!"] if snap.get("disk_read_only") else []),
        *(["系统待重启"] if snap.get("reboot_required") else []),
    ]
    if sys_parts:
        rows.append(("系统详情", " ｜ ".join(sys_parts)))

    tr_html = "".join(
        f'<tr><td style="padding:7px 0;border-bottom:1px solid #eef2f6;color:#64748b;font-size:13px;width:38%;vertical-align:top;">{esc(k)}</td>'
        f'<td style="padding:7px 0;border-bottom:1px solid #eef2f6;color:#0f172a;font-size:13px;font-weight:600;text-align:right;">{esc(v)}</td></tr>'
        for k, v in rows
    )
    rows_html = f'<table role="presentation" style="width:100%;border-collapse:collapse;margin:10px 0;">{tr_html}</table>' if tr_html else ""
    btn_html = f'<div style="margin:16px 0 4px;"><a href="{esc(dash_url)}" style="display:inline-block;background:#0f172a;color:#ffffff;text-decoration:none;padding:10px 16px;border-radius:8px;font-size:13px;font-weight:600;">打开实时监控看板</a></div>' if dash_url else ""
    html_body = (
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>'
        '<body style="margin:0;padding:14px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',\'PingFang SC\',\'Microsoft YaHei\',sans-serif;">'
        '<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;">'
        f'<div style="padding:18px 20px;border-bottom:1px solid #f1f5f9;"><span style="display:inline-block;padding:3px 10px;border-radius:999px;background:{bg};color:{fg};font-size:12px;font-weight:700;">{esc(badge)}</span>'
        f'<h2 style="margin:10px 0 4px;font-size:18px;color:#0f172a;">{esc(title)}</h2><div style="font-size:12px;color:#64748b;">时间：{esc(time_s)} (UTC+8)</div></div>'
        f'<div style="padding:14px 20px 18px;">{rows_html}{render_metric_grid(snap)}{extra_html}{btn_html}'
        '<div style="margin-top:14px;padding-top:10px;border-top:1px solid #f1f5f9;font-size:11px;color:#94a3b8;">由 server-monitor (Cloudflare Worker + GitHub Actions) 自动推送</div></div></div></body></html>'
    )
    text_lines = [title, f"时间: {time_s} (UTC+8)", "", *(f"- {k}: {v}" for k, v in rows), *extra_text]
    if dash_url:
        text_lines.extend(["", f"看板地址: {dash_url}"])
    return subject.replace("\r", " ").replace("\n", " ")[:150], "\n".join(text_lines), html_body


def send_smtp(subject: str, text_body: str, html_body: str) -> None:
    host = os.environ.get("SMTP_HOST", "").strip() or "smtp.qq.com"
    port = int(os.environ.get("SMTP_PORT", "").strip() or "465")
    user, password = os.environ.get("SMTP_USER", "").strip(), os.environ.get("SMTP_PASS", "").strip()
    to_raw = os.environ.get("SMTP_TO", "").strip() or user
    if not user or not password or not to_raw:
        raise RuntimeError("Missing required env vars: SMTP_USER / SMTP_PASS / SMTP_TO")
    recipients = [x.strip() for x in to_raw.replace(";", ",").split(",") if x.strip()]
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = formataddr((str(Header(os.environ.get("SMTP_FROM_NAME", "").strip() or "服务器监控告警", "utf-8")), user))
    msg["To"] = ", ".join(recipients)
    msg.set_content(text_body)
    msg.add_alternative(html_body, subtype="html")
    ctx = ssl.create_default_context()
    if port == 465:
        with smtplib.SMTP_SSL(host, port, timeout=20, context=ctx) as s:
            s.login(user, password)
            s.send_message(msg, from_addr=user, to_addrs=recipients)
    else:
        with smtplib.SMTP(host, port, timeout=20) as s:
            s.ehlo(); s.starttls(context=ctx); s.ehlo()
            s.login(user, password)
            s.send_message(msg, from_addr=user, to_addrs=recipients)


def parse_payload(raw: str) -> dict[str, Any]:
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError(f"Expected JSON object for CLIENT_PAYLOAD, got {type(parsed).__name__}")
    return parsed


def main() -> int:
    ap = argparse.ArgumentParser(description="Send server-monitor email notification")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    event_name = os.environ.get("EVENT_NAME", "").strip()
    raw = os.environ.get("CLIENT_PAYLOAD", "").strip() or os.environ.get("EVENT_PAYLOAD", "").strip()
    note = os.environ.get("MANUAL_NOTE", "").strip()
    if (event_name == "repository_dispatch" and raw) or (raw and not event_name):
        payload = parse_payload(raw)
    else:
        payload = {"kind": "test", "severity": "ok", **({"note": note} if note else {})}

    subject, text_body, html_body = render_email(payload)
    if args.dry_run:
        print(f"SUBJECT: {subject}\n{text_body}")
        return 0
    send_smtp(subject, text_body, html_body)
    print(f"[ok] email sent: {subject}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
