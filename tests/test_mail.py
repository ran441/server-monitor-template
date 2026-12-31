#!/usr/bin/env python3
"""Python 单元测试：覆盖 send_mail.py 邮件模板/安全防护以及 agent.py 核心辅助函数。"""

from __future__ import annotations

# 使用 importlib 按文件路径动态加载模块，无需额外安装或修改 sys.path
import importlib.util
import os
import tempfile
from pathlib import Path

# 定位仓库根目录（tests/ 的上一级目录）
ROOT = Path(__file__).resolve().parents[1]


def load_module(name: str, path: Path):
    """按绝对路径动态加载目标 Python 脚本为可调用模块对象。"""
    spec = importlib.util.spec_from_file_location(name, str(path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_send_mail():
    """验证全部 7 类事件邮件渲染、XSS 转义防护、危险协议链接拦截与月出站流量展示。"""
    sm = load_module("send_mail", ROOT / ".github" / "scripts" / "send_mail.py")

    # 1. 验证手动测试邮件主题、备注透传与 XSS 转义
    subj, txt, html_body = sm.render_email({"kind": "test", "severity": "ok", "note": "冒烟测试 <b>ok</b>"})
    assert "[测试]" in subj and "QQ" in txt and "连通测试" in html_body
    assert "冒烟测试 <b>ok</b>" in txt and "&lt;b&gt;ok&lt;/b&gt;" in html_body

    # 1b. 非对象 JSON 载荷必须明确抛 ValueError，避免 AttributeError 崩溃
    for bad_raw in ("null", "[1,2]", '"str"'):
        try:
            sm.parse_payload(bad_raw)
            raise AssertionError(f"Expected ValueError for {bad_raw}")
        except ValueError:
            pass
    try:
        sm.render_email(None)  # type: ignore[arg-type]
        raise AssertionError("Expected ValueError for None payload")
    except ValueError:
        pass

    # 2. 验证告警邮件对恶意 <script>/<img> 载荷做实体转义、拦截 javascript: URL、并展示月出站流量
    subj, txt, html_body = sm.render_email({
        "kind": "alert",
        "severity": "crit",
        "server_name": "AWS<script>alert(1)</script>",
        "dashboard_url": "javascript:alert(1)",
        "items": [{"title": "内存严重不足", "detail": "可用 <img src=x onerror=alert(1)>"}],
        "snapshot": {
            "cpu_pct": 91.2,
            "steal_pct": 1.1,
            "mem_avail_mb": 64,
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

    # 3. 逐一验证失联、上线恢复、阈值恢复、日配额熔断、每日巡检、周报、月报模板输出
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


def test_agent_helpers():
    """验证 agent.py CPU 差值计算、强制 https:// 校验以及配置文件成对引号解析逻辑。"""
    ag = load_module("agent", ROOT / "agent" / "agent.py")

    # 总增量 100、空闲增量 80 -> 使用率 20.0%；Steal 增量 5 -> 5.0%；IOwait 增量 10 -> 10.0%
    used, steal, iow = ag.calc_cpu(
        {"total": 200, "idle": 150, "iowait": 30, "steal": 10},
        {"total": 100, "idle": 70, "iowait": 20, "steal": 5},
    )
    assert used == 20.0 and steal == 5.0 and iow == 10.0
    # 缺少前值基准时必须返回 (None, None, None)
    assert ag.calc_cpu({"total": 100, "idle": 50, "iowait": 5, "steal": 0}, None) == (None, None, None)
    # 非 https:// 上报地址必须被直接拦截，防止明文泄露 Bearer Token
    ok, msg = ag.post_report("http://insecure.example/report", "tok", {})
    assert not ok and "https://" in msg

    # 校验同目录多张证书自动拼接文件名防碰撞，独立目录保持简洁目录名
    import datetime as dt
    from unittest.mock import mock_open, patch
    certs = ag.read_certs(
        ["/nonexistent/ssl/a.pem", "/nonexistent/ssl/b.pem", "/nonexistent/unique-dir/fullchain.pem"],
        dt.datetime.now(dt.timezone.utc),
    )
    assert [c["name"] for c in certs] == ["ssl/a.pem", "ssl/b.pem", "unique-dir"]

    # 校验默认路由网卡探测：忽略未启用（Flags 0x0）条目并优先选最低 Metric
    fake_route = (
        "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n"
        "eth0\t00000000\t010011AC\t0000\t0\t0\t10\t00000000\n"
        "ens6\t00000000\t010011AC\t0003\t0\t0\t200\t00000000\n"
        "ens5\t00000000\t010011AC\t0003\t0\t0\t100\t00000000\n"
    )
    with patch("builtins.open", mock_open(read_data=fake_route)):
        assert ag.detect_default_iface() == "ens5"

    # 校验 server 侧网卡日/月流量统计与待确认补报机制（首次建基线 / 递增累加 / 重启衔接 / 跨日跨月重置）
    t0 = int(dt.datetime(2026, 12, 31, 15, 59, 0, tzinfo=dt.timezone.utc).timestamp())  # 2026-12-31 23:59 UTC+8
    np1, st1 = ag.compute_traffic_metrics({"iface": "ens5", "rx_bytes": 1000, "tx_bytes": 5000}, "b1", t0, None)
    assert np1["monthly_tx_bytes"] == 0 and np1["tx_delta_bytes"] == 0
    # 模拟上次上报成功（pending 清零），同分钟递增 300 字节 TX
    st1["pending_rx"] = 0
    st1["pending_tx"] = 0
    np2, st2 = ag.compute_traffic_metrics({"iface": "ens5", "rx_bytes": 1200, "tx_bytes": 5300}, "b1", t0 + 30, st1)
    assert np2["tx_delta_bytes"] == 300 and np2["monthly_tx_bytes"] == 300 and np2["daily_tx_bytes"] == 300
    # 模拟上次上报失败（未清零 pending），随后跨年跨月且重启，新 boot_id 计数为 400
    np3, st3 = ag.compute_traffic_metrics({"iface": "ens5", "rx_bytes": 100, "tx_bytes": 400}, "b2", t0 + 120, st2)
    assert np3["tx_delta_bytes"] == 700, "pending delta must carry over failed post"
    assert np3["monthly_tx_bytes"] == 400 and np3["daily_tx_bytes"] == 400, "new month/day must reset cumulative counters"
    # 模拟网卡短暂缺失：不得清零或抛异常
    np_empty, st_keep = ag.compute_traffic_metrics({}, "b2", t0 + 180, st3)
    assert np_empty == {} and st_keep is st3

    # 校验网卡 errs / drops 增量与 pending 补报
    e1, est1 = ag.compute_traffic_metrics({"iface": "ens5", "rx_bytes": 1000, "tx_bytes": 2000, "errs": 2, "drops": 5}, "b1", t0, None)
    assert e1["errs_delta"] == 0 and e1["drops_delta"] == 0
    est1["pending_rx"] = est1["pending_tx"] = est1["pending_errs"] = est1["pending_drops"] = 0
    e2, est2 = ag.compute_traffic_metrics({"iface": "ens5", "rx_bytes": 1100, "tx_bytes": 2100, "errs": 4, "drops": 12}, "b1", t0 + 30, est1)
    assert e2["errs_delta"] == 2 and e2["drops_delta"] == 7

    # 校验 oom_kill / fd / tcp / /proc/mounts 多条根挂载取末条（mock /proc 文件）
    with patch("builtins.open", mock_open(read_data="rootfs / rootfs rw 0 0\n/dev/root / ext4 ro,relatime 0 0\n")):
        assert ag.is_mount_readonly("/") is True
    with patch("builtins.open", mock_open(read_data="/dev/root / ext4 ro 0 0\n/dev/root / ext4 rw,relatime 0 0\n")):
        assert ag.is_mount_readonly("/") is False
    with patch("builtins.open", mock_open(read_data="nr_free_pages 100\noom_kill 3\n")):
        assert ag.read_oom_kill() == 3
    with patch("builtins.open", mock_open(read_data="1024\t24\t10000\n")):
        fd_res = ag.read_fd_usage()
        assert fd_res["used"] == 1000 and fd_res["max"] == 10000 and fd_res["used_pct"] == 10.0
    fake_tcp = (
        "  sl  local_address rem_address   st\n"
        "   0: 00000000:0050 00000000:0000 0A\n"
        "   1: 0100007F:1F90 0100007F:C350 01\n"
        "   2: 0100007F:1F90 0100007F:C351 06\n"
    )
    with patch("builtins.open", mock_open(read_data=fake_tcp)):
        tcp_res = ag.read_tcp_counts()
        # mock 读取了 tcp 和 tcp6 两次，所以每项计数翻倍
        assert tcp_res == {"established": 2, "time_wait": 2, "listen": 2}

    # 校验 read_memory_kb / read_fast_sample 返回原始整数（不做百分比计算）
    fake_mem = "MemTotal:       930816 kB\nMemAvailable:   430080 kB\nSwapTotal:     1572864 kB\nSwapFree:      1500000 kB\n"
    with patch("builtins.open", mock_open(read_data=fake_mem)):
        mk = ag.read_memory_kb()
        assert mk == {"total_kb": 930816, "avail_kb": 430080, "swap_total_kb": 1572864, "swap_free_kb": 1500000}
    with patch.object(ag, "read_cpu_ticks", return_value={"total": 1000, "idle": 900, "iowait": 20, "steal": 5}), \
         patch.object(ag, "read_memory_kb", return_value={"total_kb": 930816, "avail_kb": 430080, "swap_total_kb": 1572864, "swap_free_kb": 1500000}):
        pt, tot_kb, sw_kb = ag.read_fast_sample(1700000000)
        assert pt == [1700000000, 1000, 900, 20, 5, 430080, 1500000] and tot_kb == 930816 and sw_kb == 1572864

    # 校验邮件渲染包含新增系统详情 / Top 进程 / 探活 / 异常单元 / 1s 峰值与最低值
    _, txt_ext, html_ext = sm_mod_for_ext().render_email({
        "kind": "alert",
        "severity": "crit",
        "server_name": "示例节点",
        "items": [{"title": "触发内核 OOM Kill", "detail": "oom_kill 0 → 1"}],
        "snapshot": {
            "cpu_pct": 40,
            "cpu_max_pct": 92.5,
            "mem_avail_mb": 220,
            "mem_avail_min_mb": 140,
            "mem_total_mb": 909,
            "mem_used_pct": 75.8,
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
    assert "certbot.service" in txt_ext and "python3:310M" in html_ext and "根盘只读!" in txt_ext and "127.0.0.1:8080:失败" in html_ext and "1s峰 92.5%" in html_ext and "1s低 140" in html_ext

    # 校验 load_env_file 仅剥离成对首尾引号，保留等号与值内部单引号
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
        # 清理临时文件与测试环境变量
        p.unlink(missing_ok=True)
        os.environ.pop("TEST_SM_A", None)
        os.environ.pop("TEST_SM_B", None)


def sm_mod_for_ext():
    return load_module("send_mail", ROOT / ".github" / "scripts" / "send_mail.py")


if __name__ == "__main__":
    test_send_mail()
    test_agent_helpers()
    print("ALL PYTHON MAIL & AGENT TESTS PASSED!")
