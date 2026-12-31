#!/usr/bin/env python3
"""server-monitor 极简指标采集与上报器（仅使用 Python 3 标准库，无监听端口）。"""

from __future__ import annotations

import argparse
import datetime as dt
import http.client
import json
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

DEFAULT_ENV_FILE = Path("/etc/server-monitor.env")
TRAFFIC_STATE_FILE = Path("/var/lib/server-monitor/traffic.json")  # 持久化：日/月流量与补报队列
DOCKER_SOCK = "/var/run/docker.sock"


def _read_json(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_json(path: Path, data: dict[str, Any]) -> None:
    """原子写入 JSON（临时文件 + os.replace），防断电损坏状态文件。"""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        pass


def load_env_file(path: Path) -> None:
    """解析 KEY=VALUE 配置文件至 os.environ（不覆盖外部已设置变量）。"""
    if not path.exists():
        return
    try:
        for raw in path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = (x.strip() for x in line.split("=", 1))
            if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
                v = v[1:-1]
            if k and k not in os.environ:
                os.environ[k] = v
    except OSError:
        pass


def read_cpu_ticks() -> dict[str, int]:
    """读取 /proc/stat 第一行汇总 CPU 时间片。"""
    with open("/proc/stat", "r", encoding="utf-8") as f:
        nums = [int(x) for x in f.readline().split()[1:9]]
    nums.extend([0] * (8 - len(nums)))
    _, _, _, idle, iowait, _, _, steal = nums
    return {"total": sum(nums), "idle": idle + iowait, "iowait": iowait, "steal": steal}


def calc_cpu(cur: dict[str, int], prev: dict[str, int] | None) -> tuple[float | None, float | None, float | None]:
    """按前后两次快照计算 (cpu_pct, steal_pct, iowait_pct)。"""
    if not prev:
        return None, None, None
    dt_tot = cur["total"] - int(prev.get("total", 0))
    dt_idl = cur["idle"] - int(prev.get("idle", 0))
    dt_stl = cur["steal"] - int(prev.get("steal", 0))
    if dt_tot <= 0 or dt_idl < 0 or dt_stl < 0:
        return None, None, None
    pct = lambda v: round(max(0.0, min(100.0, v * 100.0 / dt_tot)), 1)
    iow = pct(int(cur["iowait"]) - int(prev["iowait"])) if "iowait" in cur and "iowait" in prev and int(cur["iowait"]) >= int(prev["iowait"]) else None
    return pct(dt_tot - dt_idl), pct(dt_stl), iow


def read_memory_kb() -> dict[str, int]:
    """解析 /proc/meminfo 原始 KiB 数值（不做百分比换算，交由 Worker 统一计算）。"""
    info: dict[str, int] = {}
    with open("/proc/meminfo", "r", encoding="utf-8") as f:
        for line in f:
            if ":" in line:
                k, rest = line.split(":", 1)
                tok = rest.strip().split()
                if tok and tok[0].isdigit():
                    info[k] = int(tok[0])
    return {
        "total_kb": info.get("MemTotal", 0),
        "avail_kb": info.get("MemAvailable", info.get("MemFree", 0)),
        "swap_total_kb": info.get("SwapTotal", 0),
        "swap_free_kb": info.get("SwapFree", 0),
    }


def read_fast_sample(now_ts: int | None = None) -> tuple[list[int], int, int]:
    """每秒采集 1 次原始 CPU tick 与内存/Swap 空闲 KiB，零子进程、零百分比计算。"""
    c = read_cpu_ticks()
    m = read_memory_kb()
    ts = int(time.time()) if now_ts is None else now_ts
    return [ts, c["total"], c["idle"], c["iowait"], c["steal"], m["avail_kb"], m["swap_free_kb"]], m["total_kb"], m["swap_total_kb"]


def is_mount_readonly(mount_point: str = "/") -> bool:
    """检查宿主机真实挂载表（优先 /proc/1/mounts）中指定挂载点最后一条记录是否为只读（ro）。

    说明：server-monitor.service 启用了 ProtectSystem=strict，进程自身视图的 /proc/mounts
    和 statvfs.f_flag 会把 / 标成只读，必须读取 PID 1（宿主机根命名空间）才反映真实状态。
    """
    ro = False
    for mounts_path in ("/proc/1/mounts", "/proc/mounts"):
        try:
            with open(mounts_path, "r", encoding="utf-8") as f:
                matched = False
                for line in f:
                    cols = line.split()
                    if len(cols) >= 4 and cols[1] == mount_point:
                        ro = "ro" in cols[3].split(",")
                        matched = True
                if matched:
                    return ro
        except OSError:
            continue
    return ro


def read_disk(path: str = "/") -> dict[str, Any]:
    """读取挂载点容量、inode 使用率与宿主机真实只读状态（口径同 df -h / df -i）。"""
    st = os.statvfs(path)
    total = st.f_blocks * st.f_frsize
    used = max(0, total - st.f_bfree * st.f_frsize)
    avail = st.f_bavail * st.f_frsize
    in_used = max(0, st.f_files - st.f_ffree)
    in_den = in_used + st.f_favail
    return {
        "total_gb": round(total / (1024 ** 3), 2),
        "avail_gb": round(avail / (1024 ** 3), 2),
        "used_pct": round(used * 100.0 / (used + avail), 1) if used + avail else 0.0,
        "inode_used_pct": round(in_used * 100.0 / in_den, 1) if in_den else 0.0,
        "read_only": is_mount_readonly(path),
    }


def detect_default_iface() -> str:
    """从 /proc/net/route 选择已启用（RTF_UP）且跃点最低的默认路由网卡。"""
    cands: list[tuple[int, str]] = []
    try:
        with open("/proc/net/route", "r", encoding="utf-8") as f:
            for line in f.readlines()[1:]:
                cols = line.split()
                if len(cols) >= 7 and cols[1] == "00000000":
                    try:
                        if int(cols[3], 16) & 1:
                            cands.append((int(cols[6]), cols[0]))
                    except ValueError:
                        continue
    except OSError:
        return ""
    return min(cands)[1] if cands else ""


def read_net_bytes(iface: str) -> dict[str, Any]:
    """读取 /proc/net/dev 中指定网卡的累计收发字节与错包/丢包计数。"""
    if not iface:
        return {}
    try:
        with open("/proc/net/dev", "r", encoding="utf-8") as f:
            for line in f.readlines()[2:]:
                if ":" in line:
                    name, rest = line.split(":", 1)
                    if name.strip() == iface:
                        c = rest.split()
                        if len(c) >= 9:
                            ed = len(c) >= 12
                            return {
                                "iface": iface,
                                "rx_bytes": int(c[0]),
                                "tx_bytes": int(c[8]),
                                "errs": int(c[2]) + int(c[10]) if ed else 0,
                                "drops": int(c[3]) + int(c[11]) if ed else 0,
                            }
    except OSError:
        pass
    return {}


def compute_traffic_metrics(
    net_raw: dict[str, Any],
    boot_id: str,
    now_ts: int,
    prev: dict[str, Any] | None,
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """计算网卡区间增量（含失败补报 pending）、当日/本月累计流量及 errs/drops 增量。"""
    if not net_raw or "rx_bytes" not in net_raw or "tx_bytes" not in net_raw:
        return {}, prev

    iface = str(net_raw.get("iface") or "")
    cur = {k: max(0, int(net_raw.get(k) or 0)) for k in ("rx_bytes", "tx_bytes", "errs", "drops")}
    d = dt.datetime.fromtimestamp(now_ts, tz=dt.timezone(dt.timedelta(hours=8)))
    day_key, month_key = d.strftime("%Y-%m-%d"), d.strftime("%Y-%m")

    if not prev or not isinstance(prev, dict):
        st = {
            "iface": iface, "boot_id": boot_id, "day": day_key, "month": month_key,
            "last_rx": cur["rx_bytes"], "last_tx": cur["tx_bytes"],
            "last_errs": cur["errs"], "last_drops": cur["drops"],
            "daily_rx": 0, "daily_tx": 0, "monthly_rx": 0, "monthly_tx": 0,
            "pending_rx": 0, "pending_tx": 0, "pending_errs": 0, "pending_drops": 0,
        }
    else:
        same_if = str(prev.get("iface") or "") == iface
        p_boot = str(prev.get("boot_id") or "")
        rebooted = same_if and p_boot and boot_id and p_boot != boot_id
        same_boot = same_if and p_boot == boot_id and cur["rx_bytes"] >= int(prev.get("last_rx") or 0) and cur["tx_bytes"] >= int(prev.get("last_tx") or 0)
        has_ed = "last_errs" in prev and "last_drops" in prev

        def delta(cur_v: int, prev_k: str, ed: bool = False) -> int:
            if rebooted:
                return cur_v
            if same_boot and (not ed or has_ed):
                return max(0, cur_v - max(0, int(prev.get(prev_k) or 0)))
            return 0

        dr, dx = delta(cur["rx_bytes"], "last_rx"), delta(cur["tx_bytes"], "last_tx")
        de, dd = delta(cur["errs"], "last_errs", True), delta(cur["drops"], "last_drops", True)
        same_d = str(prev.get("day") or "") == day_key
        same_m = str(prev.get("month") or "") == month_key
        st = {
            "iface": iface, "boot_id": boot_id, "day": day_key, "month": month_key,
            "last_rx": cur["rx_bytes"], "last_tx": cur["tx_bytes"],
            "last_errs": cur["errs"], "last_drops": cur["drops"],
            "daily_rx": (max(0, int(prev.get("daily_rx") or 0)) if same_d else 0) + dr,
            "daily_tx": (max(0, int(prev.get("daily_tx") or 0)) if same_d else 0) + dx,
            "monthly_rx": (max(0, int(prev.get("monthly_rx") or 0)) if same_m else 0) + dr,
            "monthly_tx": (max(0, int(prev.get("monthly_tx") or 0)) if same_m else 0) + dx,
            "pending_rx": max(0, int(prev.get("pending_rx") or 0)) + dr,
            "pending_tx": max(0, int(prev.get("pending_tx") or 0)) + dx,
            "pending_errs": max(0, int(prev.get("pending_errs") or 0)) + de,
            "pending_drops": max(0, int(prev.get("pending_drops") or 0)) + dd,
        }

    return {
        "iface": iface, "rx_bytes": cur["rx_bytes"], "tx_bytes": cur["tx_bytes"],
        "rx_delta_bytes": st["pending_rx"], "tx_delta_bytes": st["pending_tx"],
        "daily_rx_bytes": st["daily_rx"], "daily_tx_bytes": st["daily_tx"],
        "monthly_rx_bytes": st["monthly_rx"], "monthly_tx_bytes": st["monthly_tx"],
        "errs_delta": st["pending_errs"], "drops_delta": st["pending_drops"],
    }, st


class _UnixHTTP(http.client.HTTPConnection):
    def __init__(self, sock_path: str, timeout: float = 3.0) -> None:
        super().__init__("localhost", timeout=timeout)
        self._sock_path = sock_path

    def connect(self) -> None:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(self.timeout)
        s.connect(self._sock_path)
        self.sock = s


def _docker_json(path: str) -> Any:
    c = _UnixHTTP(DOCKER_SOCK, timeout=3.0)
    try:
        c.request("GET", path)
        r = c.getresponse()
        body = r.read()
        if r.status >= 400:
            raise RuntimeError(f"docker HTTP {r.status}")
        return json.loads(body.decode("utf-8"))
    finally:
        c.close()


def read_docker() -> list[dict[str, Any]]:
    """直连 Docker Socket 获取容器状态、健康度与 RestartCount（详情失败传 None）。"""
    if not os.path.exists(DOCKER_SOCK):
        return []
    try:
        items = _docker_json("/containers/json?all=1")
    except Exception:
        return []
    out = []
    for item in items:
        cid = item.get("Id", "")
        names = item.get("Names") or []
        status = str(item.get("Status") or "")
        restarts: int | None = None
        started_at = ""
        try:
            detail = _docker_json(f"/containers/{cid}/json")
            restarts = int(detail.get("RestartCount") or 0)
            started_at = str((detail.get("State") or {}).get("StartedAt") or "")
        except Exception:
            pass
        out.append({
            "name": names[0].lstrip("/") if names else cid[:12],
            "state": str(item.get("State") or "unknown"),
            "health": "unhealthy" if "(unhealthy)" in status else ("healthy" if "(healthy)" in status else "none"),
            "restart_count": restarts,
            "started_at": started_at,
        })
    return out


def read_services(names: list[str]) -> dict[str, str]:
    """批量调用 systemctl is-active 检查关注服务。"""
    if not names:
        return {}
    try:
        p = subprocess.run(["systemctl", "is-active", *names], capture_output=True, text=True, timeout=5, check=False)
        lines = [x.strip() for x in p.stdout.splitlines()]
        return {n: (lines[i] if i < len(lines) and lines[i] else "unknown") for i, n in enumerate(names)}
    except Exception as exc:
        return {n: f"error:{exc}" for n in names}


def read_certs(paths: list[str], now_utc: dt.datetime) -> list[dict[str, Any]]:
    """用 openssl 读取 TLS 证书剩余天数（同父目录多证书自动拼文件名防碰撞）。"""
    counts: dict[str, int] = {}
    for p in paths:
        pn = Path(p).parent.name or p
        counts[pn] = counts.get(pn, 0) + 1
    res = []
    for path in paths:
        pp = Path(path)
        pn = pp.parent.name or path
        label = f"{pn}/{pp.name}" if counts.get(pn, 0) > 1 else pn
        if not os.path.exists(path):
            res.append({"name": label, "ok": False, "days_left": None, "error": "missing"})
            continue
        try:
            p = subprocess.run(["openssl", "x509", "-in", path, "-noout", "-enddate"], capture_output=True, text=True, timeout=5, check=True)
            m = re.search(r"notAfter=(.+)", p.stdout.strip())
            if not m:
                raise ValueError("bad openssl output")
            exp = dt.datetime.strptime(m.group(1).strip(), "%b %d %H:%M:%S %Y %Z").replace(tzinfo=dt.timezone.utc)
            res.append({"name": label, "ok": True, "days_left": round((exp - now_utc).total_seconds() / 86400.0, 2)})
        except Exception as exc:
            res.append({"name": label, "ok": False, "days_left": None, "error": str(exc)})
    return res


def read_oom_kill() -> int | None:
    try:
        with open("/proc/vmstat", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("oom_kill "):
                    return int(line.split()[1])
    except (OSError, ValueError, IndexError):
        pass
    return None


def read_fd_usage() -> dict[str, Any]:
    try:
        with open("/proc/sys/fs/file-nr", "r", encoding="utf-8") as f:
            c = f.read().split()
        if len(c) >= 3:
            used, mx = max(0, int(c[0]) - int(c[1])), max(0, int(c[2]))
            return {"used": used, "max": mx, "used_pct": round(used * 100.0 / mx, 2) if mx else 0.0}
    except (OSError, ValueError):
        pass
    return {}


def read_tcp_counts() -> dict[str, int]:
    cnt = {"01": 0, "06": 0, "0A": 0}
    for path in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            with open(path, "r", encoding="utf-8") as f:
                for line in f.readlines()[1:]:
                    c = line.split()
                    if len(c) >= 4 and c[3] in cnt:
                        cnt[c[3]] += 1
        except OSError:
            pass
    return {"established": cnt["01"], "time_wait": cnt["06"], "listen": cnt["0A"]}


def read_failed_units(limit: int = 10) -> list[str]:
    try:
        p = subprocess.run(["systemctl", "--failed", "--no-legend", "--plain"], capture_output=True, text=True, timeout=5, check=False)
        return [line.split()[0] for line in p.stdout.splitlines() if line.strip()][:limit]
    except Exception:
        return []


def read_probes(ports: list[str], urls: list[str], budget_sec: float = 10.0) -> list[dict[str, Any]]:
    """可选本地 TCP/HTTP 探活（总预算保护，防止拖超 TimeoutStartSec）。"""
    out: list[dict[str, Any]] = []
    deadline = time.monotonic() + budget_sec
    targets = [(t.strip(), "tcp") for t in ports if t.strip()] + [
        (u.strip(), "http") for u in urls if u.strip().startswith(("http://", "https://"))
    ]
    for target, kind in targets:
        if time.monotonic() >= deadline:
            break
        t0 = time.monotonic()
        try:
            if kind == "tcp":
                host, port_s = target.rsplit(":", 1) if ":" in target else ("127.0.0.1", target)
                with socket.create_connection((host.strip("[]") or "127.0.0.1", int(port_s)), timeout=2.5):
                    pass
                out.append({"target": target, "kind": kind, "ok": True, "latency_ms": int((time.monotonic() - t0) * 1000)})
            else:
                req = urllib.request.Request(target, headers={"User-Agent": "server-monitor-probe/1.0"})
                with urllib.request.urlopen(req, timeout=3.0) as resp:
                    ok = 200 <= resp.status < 400
                    e: dict[str, Any] = {"target": target, "kind": kind, "ok": ok, "latency_ms": int((time.monotonic() - t0) * 1000)}
                    if not ok:
                        e["error"] = f"HTTP {resp.status}"
                    out.append(e)
        except Exception as exc:
            out.append({"target": target, "kind": kind, "ok": False, "latency_ms": int((time.monotonic() - t0) * 1000), "error": str(exc)[:80]})
    return out


def read_top_procs(limit: int = 3) -> list[str]:
    """每次上报周期读取 RSS Top N 进程（无阈值判断，是否展示/告警交由 Worker 决定）。"""
    procs: list[tuple[int, str]] = []
    try:
        pids = [e for e in os.listdir("/proc") if e.isdigit()]
    except OSError:
        return []
    for pid in pids:
        try:
            name, rss_kb = "", 0
            with open(f"/proc/{pid}/status", "r", encoding="utf-8") as f:
                for line in f:
                    if line.startswith("Name:"):
                        name = line.split(":", 1)[1].strip()[:20]
                    elif line.startswith("VmRSS:"):
                        tok = line.split(":", 1)[1].strip().split()
                        if tok and tok[0].isdigit():
                            rss_kb = int(tok[0])
            if name and rss_kb > 0:
                procs.append((rss_kb, name))
        except OSError:
            continue
    procs.sort(reverse=True)
    return [f"{name}:{round(kb / 1024)}M" for kb, name in procs[:limit]]


def _csv_env(name: str) -> list[str]:
    return [x.strip() for x in os.environ.get(name, "").split(",") if x.strip()]


def collect_payload(
    server_id: str,
    samples: list[list[int]] | None = None,
    mem_total_kb: int = 0,
    swap_total_kb: int = 0,
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """组装 60s 批量上报载荷：附带每秒原始 samples（交由 Worker 计算均值/峰值/阈值）。"""
    now_ts = int(time.time())
    now_utc = dt.datetime.fromtimestamp(now_ts, tz=dt.timezone.utc)
    uptime_sec = int(float(Path("/proc/uptime").read_text(encoding="utf-8").split()[0]))
    load = [float(x) for x in Path("/proc/loadavg").read_text(encoding="utf-8").split()[:3]]
    boot_id = Path("/proc/sys/kernel/random/boot_id").read_text(encoding="utf-8").strip()

    if not samples:
        s1, mem_total_kb, swap_total_kb = read_fast_sample(now_ts)
        time.sleep(0.35)
        s2, mem_total_kb, swap_total_kb = read_fast_sample()
        samples = [s1, s2]

    iface = os.environ.get("NET_IFACE", "").strip() or detect_default_iface()
    net_payload, next_traffic = compute_traffic_metrics(read_net_bytes(iface), boot_id, now_ts, _read_json(TRAFFIC_STATE_FILE) or None)

    return {
        "server_id": server_id,
        "ts": now_ts,
        "hostname": socket.gethostname(),
        "boot_id": boot_id,
        "uptime_sec": uptime_sec,
        "vcpu": os.cpu_count() or 1,
        "load": load,
        "memory": {"total_kb": mem_total_kb, "swap_total_kb": swap_total_kb},
        "samples": samples,
        "disk": read_disk("/"),
        "network": net_payload,
        "oom_kill": read_oom_kill(),
        "fd": read_fd_usage(),
        "tcp": read_tcp_counts(),
        "failed_units": read_failed_units(10),
        "reboot_required": os.path.exists("/var/run/reboot-required"),
        "probes": read_probes(_csv_env("WATCH_PORTS"), _csv_env("WATCH_URLS")),
        "top_procs": read_top_procs(3),
        "docker": read_docker(),
        "services": read_services(_csv_env("WATCH_SERVICES")),
        "certs": read_certs(_csv_env("WATCH_CERTS"), now_utc),
    }, next_traffic


def post_report(url: str, token: str, payload: dict[str, Any]) -> tuple[bool, str]:
    if not url.startswith("https://"):
        return False, "REPORT_URL must use https://"
    req = urllib.request.Request(
        url,
        data=json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}", "User-Agent": "server-monitor-agent/2.1"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            return 200 <= resp.status < 300, f"HTTP {resp.status} {resp.read().decode('utf-8', errors='replace')[:200]}"
    except urllib.error.HTTPError as exc:
        return False, f"HTTP {exc.code} {exc.read().decode('utf-8', errors='replace')[:200]}"
    except Exception as exc:
        return False, str(exc)


def _save_traffic(next_traffic: dict[str, Any] | None, ok: bool) -> None:
    if next_traffic is not None:
        if ok:
            for k in ("pending_rx", "pending_tx", "pending_errs", "pending_drops"):
                next_traffic[k] = 0
        _write_json(TRAFFIC_STATE_FILE, next_traffic)


def run_daemon(server_id: str, url: str, token: str, interval: int, sample_sec: float) -> int:
    """轻量常驻采样循环：每秒读 2 个 /proc 文件攒原始样本，每 interval 秒发 1 次 POST。"""
    stop_event = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda _s, _f: stop_event.set())

    max_samples = max(2, int(round(interval / sample_sec)) + 1)
    buf: list[list[int]] = []
    mem_total_kb, swap_total_kb = 0, 0
    next_sample = time.monotonic()
    next_flush = next_sample + interval

    while not stop_event.is_set():
        now_m = time.monotonic()
        try:
            pt, mem_total_kb, swap_total_kb = read_fast_sample()
            buf.append(pt)
            if len(buf) > max_samples:
                del buf[: len(buf) - max_samples]
        except Exception as exc:
            print(f"[warn] sample failed: {exc}", file=sys.stderr, flush=True)

        if now_m >= next_flush and len(buf) >= 2:
            batch = buf[:]
            try:
                payload, next_traffic = collect_payload(server_id, batch, mem_total_kb, swap_total_kb)
                ok, info = post_report(url, token, payload)
                _save_traffic(next_traffic, ok)
                if not ok:
                    print(f"[warn] report failed: {info}", file=sys.stderr, flush=True)
            except Exception as exc:
                print(f"[warn] flush failed: {exc}", file=sys.stderr, flush=True)
            # 仅保留最后 1 个原始点作为下个 60s 窗口的 CPU tick 起点（连续覆盖无盲区）
            buf = batch[-1:]
            while next_flush <= time.monotonic():
                next_flush += interval

        next_sample += sample_sec
        delay = next_sample - time.monotonic()
        if delay < -sample_sec:
            next_sample = time.monotonic()
            delay = sample_sec
        if delay > 0:
            stop_event.wait(delay)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Minimal Linux raw metrics sampler for server-monitor")
    ap.add_argument("--env", type=Path, default=DEFAULT_ENV_FILE)
    ap.add_argument("--once", action="store_true", help="collect once and exit")
    ap.add_argument("--dry-run", action="store_true", help="collect once and print JSON without sending")
    ap.add_argument("--interval", type=int, default=60, help="report interval in seconds (default: 60)")
    ap.add_argument("--sample-sec", type=float, default=1.0, help="local raw sample interval in seconds (default: 1.0)")
    args = ap.parse_args()

    load_env_file(args.env)
    server_id = os.environ.get("SERVER_ID", "").strip() or socket.gethostname()
    url, token = os.environ.get("REPORT_URL", "").strip(), os.environ.get("REPORT_TOKEN", "").strip()
    if args.dry_run:
        payload, _ = collect_payload(server_id)
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0
    if not url or not token:
        print("[error] REPORT_URL or REPORT_TOKEN missing in /etc/server-monitor.env", file=sys.stderr)
        return 2
    if args.once:
        payload, next_traffic = collect_payload(server_id)
        ok, info = post_report(url, token, payload)
        _save_traffic(next_traffic, ok)
        if not ok:
            print(f"[warn] report failed: {info}", file=sys.stderr)
            return 1
        return 0
    return run_daemon(server_id, url, token, max(10, args.interval), max(0.5, args.sample_sec))


if __name__ == "__main__":
    raise SystemExit(main())
