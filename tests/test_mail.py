"""邮件模板、XSS 转义防护与无状态原始采集器（agent.py）单元测试。"""

from __future__ import annotations

import importlib.util
import os
import sys
import tempfile
from pathlib import Path
from unittest.mock import mock_open, patch

ROOT = Path(__file__).resolve().parent.parent


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_send_mail():
    sm = load_module("send_mail", ROOT / ".github" / "scripts" / "send_mail.py")
    for bad in ("", "null", "[]", "{bad json"):
        try:
            sm.parse_payload(bad)
            raise AssertionError(f"expected ValueError for {bad!r}")
        except ValueError:
            pass
    assert sm.parse_payload('{"kind":"alert"}') == {"kind": "alert"}

    subj, _, html_body = sm.render_email({
        "kind": "alert",
        "severity": "crit",
        "server_name": "<script>alert(1)</script>",
        "time_utc8": "2026-12-29 15:00:00",
        "dashboard_url": "javascript:alert(1)",
        "items": [{"severity": "crit", "title": "容器异常", "detail": "<img src=x onerror=alert(1)>"}],
        "snapshot": {
            "cpu_pct": 91.2,
            "cpu_max_pct": 97.5,
            "steal_pct": 1.1,
            "mem_avail_mb": 64,
            "mem_avail_min_mb": 42,
            "mem_total_mb": 909,
            "mem_used_pct": 93.0,
            "disk_avail_gb": 2.1,
            "disk_used_pct": 68.5,
            "monthly_tx_gb": 76.5,
            "monthly_tx_free_gb": 100,
            "uptime_text": "5天2小时",
            "containers": ["app-a:running"],
            "certs": ["example.com:5.5天"],
        },
    })
    assert "[严重告警]" in subj
    assert "<script>" not in html_body
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in html_body
    assert "javascript:alert(1)" not in html_body
    assert "&lt;img src=x onerror=alert(1)&gt;" in html_body
    assert "76.5 / 100 GiB" in html_body
    assert "1s峰 97.5%" in html_body and "1s低 42" in html_body

    digest_payload = {
        "kind": "digest",
        "severity": "ok",
        "servers": [{
            "server_name": "示例节点",
            "offline": False,
            "last_seen_utc8": "2026-12-29 20:59:00",
            "dashboard_url": "https://worker.example/dashboard",
            "snapshot": {"cpu_pct": 2.1, "mem_avail_mb": 430, "disk_used_pct": 67, "monthly_tx_gb": 1.25, "uptime_text": "5天"},
            "today": {"sla_pct": 99.9, "cpu_avg": 3.2, "cpu_max": 28.0, "tx_bytes": 1024 ** 3, "alert_count": 0, "reboot_count": 0},
        }],
    }
    weekly_payload = {
        "kind": "weekly_digest",
        "severity": "ok",
        "period_label": "2026-12-21 ~ 2026-12-27",
        "servers": [{
            "server_name": "示例节点",
            "monthly_tx_free_gb": 100,
            "dashboard_url": "https://worker.example/dashboard",
            "summary": {"sla_pct": 99.8, "cpu_avg": 4.1, "cpu_max": 52.0, "mem_avail_min": 280, "disk_max": 68, "tx_gb": 3.5, "alert_count": 1, "reboot_count": 0},
            "days": [{"label": "12-21", "tx_gb": 0.5}, {"label": "12-22", "tx_gb": 1.2}],
        }],
    }
    monthly_payload = {
        "kind": "monthly_digest",
        "severity": "ok",
        "period_label": "2026-12",
        "servers": [{
            "server_name": "示例节点",
            "monthly_tx_free_gb": 100,
            "dashboard_url": "https://worker.example/dashboard",
            "summary": {"sla_pct": 99.95, "cpu_avg": 3.8, "cpu_max": 64.0, "mem_avail_min": 240, "disk_max": 70, "tx_gb": 18.4, "alert_count": 2, "reboot_count": 1},
            "days": [{"label": "01", "tx_gb": 0.6}, {"label": "02", "tx_gb": 0.9}],
        }],
    }
    for payload, expected in [
        ({"kind": "offline", "severity": "crit", "server_name": "示例节点", "offline_duration": "3分钟", "last_seen_utc8": "2026-12-29 15:00:00"}, "[失联告警]"),
        ({"kind": "online_recovered", "severity": "ok", "server_name": "示例节点", "offline_duration": "5分钟"}, "[已恢复]"),
        ({"kind": "recovered", "severity": "ok", "server_name": "示例节点", "items": [{"title": "CPU 持续偏高"}]}, "[已恢复]"),
        ({"kind": "quota_capped", "severity": "warn", "max_per_day": 20}, "[熔断保护]"),
        (digest_payload, "[每日巡检]"),
        (weekly_payload, "[周报]"),
        (monthly_payload, "[月报]"),
    ]:
        s, t, h = sm.render_email(payload)
        assert expected in s, (expected, s)
        assert "<!doctype html>" in h.lower()
        if payload is digest_payload:
            assert "示例节点 [在线]" in t and "CPU 2.1%" in t and "今日在线率 99.9%" in t
        if payload is weekly_payload:
            assert "出站流量 3.50 GiB" in t and "width:100%" in h
        if payload is monthly_payload:
            assert "18.40 / 100 GiB" in t and "width:100%" in h

    _, txt_ext, html_ext = sm.render_email({
        "kind": "alert",
        "severity": "crit",
        "server_name": "示例节点",
        "items": [{"title": "触发内核 OOM Kill", "detail": "oom_kill 0 → 1"}],
        "snapshot": {
            "cpu_pct": 40,
            "iowait_pct": 12.5,
            "inode_used_pct": 88.2,
            "fd_used_pct": 15.0,
            "tcp_estab": 20,
            "tcp_tw": 5,
            "tcp_listen": 8,
            "disk_read_only": True,
            "reboot_required": True,
            "failed_units": ["certbot.service"],
            "probes": ["127.0.0.1:8080:失败"],
            "top_procs": ["python3:310M"],
        },
    })
    assert "certbot.service" in txt_ext and "python3:310M" in html_ext and "根盘只读!" in txt_ext and "127.0.0.1:8080:失败" in html_ext


def test_agent_raw_collectors():
    """验证第一版 agent.py 严格只采集原始数据，不做单位/百分比/差值/时区计算。"""
    ag = load_module("agent", ROOT / "agent" / "agent.py")

    # 强制 https://
    ok, msg = ag.post_report("http://insecure.example/report", "tok", {})
    assert not ok and "https://" in msg

    # 原始 CPU ticks & memory KiB & fast sample
    fake_mem = "MemTotal:       930816 kB\nMemAvailable:   430080 kB\nSwapTotal:     1572864 kB\nSwapFree:      1500000 kB\n"
    with patch("builtins.open", mock_open(read_data=fake_mem)):
        assert ag.read_memory_kb() == {"total_kb": 930816, "avail_kb": 430080, "swap_total_kb": 1572864, "swap_free_kb": 1500000}
    with patch.object(ag, "read_cpu_ticks", return_value=[1000, 900, 20, 5]), \
         patch.object(ag, "read_memory_kb", return_value={"total_kb": 930816, "avail_kb": 430080, "swap_total_kb": 1572864, "swap_free_kb": 1500000}):
        pt, tot_kb, sw_kb = ag.read_fast_sample(1700000000)
        assert pt == [1700000000, 1000, 900, 20, 5, 430080, 1500000] and tot_kb == 930816 and sw_kb == 1572864

    # 默认路由网卡选择（忽略 Flags=0x0，取最低 Metric）
    fake_route = (
        "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n"
        "eth0\t00000000\t010011AC\t0000\t0\t0\t10\t00000000\n"
        "ens6\t00000000\t010011AC\t0003\t0\t0\t200\t00000000\n"
        "ens5\t00000000\t010011AC\t0003\t0\t0\t100\t00000000\n"
    )
    with patch("builtins.open", mock_open(read_data=fake_route)):
        assert ag.detect_default_iface() == "ens5"

    # 原始网卡累计计数器（无 delta、无 daily/monthly、无 tz）
    fake_net = (
        "Inter-|   Receive                                                |  Transmit\n"
        " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n"
        "  ens5: 12345 10 2 3 0 0 0 0 67890 20 4 5 0 0 0 0\n"
    )
    with patch("builtins.open", mock_open(read_data=fake_net)):
        assert ag.read_net_bytes("ens5") == {"iface": "ens5", "rx_bytes": 12345, "tx_bytes": 67890, "errs": 6, "drops": 8}

    # 原始磁盘字节 / inode / 挂载 ro 取末条
    with patch("builtins.open", mock_open(read_data="rootfs / rootfs rw 0 0\n/dev/root / ext4 ro,relatime 0 0\n")):
        assert ag.is_mount_readonly("/") is True
    with patch("builtins.open", mock_open(read_data="/dev/root / ext4 ro 0 0\n/dev/root / ext4 rw,relatime 0 0\n")):
        assert ag.is_mount_readonly("/") is False

    fake_statvfs = type("SV", (), {"f_blocks": 1000, "f_bfree": 400, "f_bavail": 350, "f_frsize": 4096, "f_files": 5000, "f_ffree": 4500, "f_favail": 4400})()
    with patch.object(ag.os, "statvfs", return_value=fake_statvfs, create=True), patch.object(ag, "is_mount_readonly", return_value=False):
        assert ag.read_disk("/") == {
            "total_bytes": 4096000, "free_bytes": 1638400, "avail_bytes": 1433600,
            "files_total": 5000, "files_free": 4500, "files_avail": 4400, "read_only": False,
        }

    # 原始 FD / oom_kill / tcp
    with patch("builtins.open", mock_open(read_data="nr_free_pages 100\noom_kill 3\n")):
        assert ag.read_oom_kill() == 3
    with patch("builtins.open", mock_open(read_data="1024\t24\t10000\n")):
        assert ag.read_fd_usage() == {"alloc": 1024, "free": 24, "max": 10000}
    fake_tcp = (
        "  sl  local_address rem_address   st\n"
        "   0: 00000000:0050 00000000:0000 0A\n"
        "   1: 0100007F:1F90 0100007F:C350 01\n"
        "   2: 0100007F:1F90 0100007F:C351 06\n"
    )
    with patch("builtins.open", mock_open(read_data=fake_tcp)):
        assert ag.read_tcp_counts() == {"established": 2, "time_wait": 2, "listen": 2}

    # 原始证书（缺失直接返回原始 path + expires_at=None）
    assert ag.read_certs(["/nonexistent/ssl/a.pem"]) == [{"path": "/nonexistent/ssl/a.pem", "ok": False, "expires_at": None, "error": "missing"}]

    # load_env_file 引号解析
    with tempfile.NamedTemporaryFile("w", delete=False, encoding="utf-8") as tf:
        tf.write('TEST_SM_A="abc=123"\nTEST_SM_B=val\'quote\n')
        p = Path(tf.name)
    try:
        os.environ.pop("TEST_SM_A", None)
        os.environ.pop("TEST_SM_B", None)
        ag.load_env_file(p)
        assert os.environ["TEST_SM_A"] == "abc=123"
        assert os.environ["TEST_SM_B"] == "val'quote"
    finally:
        p.unlink(missing_ok=True)
        os.environ.pop("TEST_SM_A", None)
        os.environ.pop("TEST_SM_B", None)


if __name__ == "__main__":
    test_send_mail()
    test_agent_raw_collectors()
    print("ALL PYTHON MAIL & STATELESS RAW AGENT TESTS PASSED!")
