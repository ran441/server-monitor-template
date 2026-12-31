#!/usr/bin/env python3
"""server-monitor 纯原始指标采集与上报器（第一版）。

设计原则：
  - 仅使用 Python 3 标准库，零第三方依赖、零监听端口、零本地状态文件、零磁盘写入
  - 只采集操作系统原始值，不做单位换算、百分比、均值/峰值、差值、时区或阈值计算
  - 每秒读取 /proc/stat 与 /proc/meminfo 缓存原始点，每 60s 批量上报 1 次至 Worker 集中计算
"""

from __future__ import annotations

import argparse
import calendar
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
DOCKER_SOCK = "/var/run/docker.sock"


def load_env_file(path: Path) -> None:
    """解析 KEY=VALUE 配置文件至 os.environ（不覆盖外部已设置变量）。"""
    if not path.is_file():
        return
    try:
        for raw in path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k, v = k.strip(), v.strip()
            if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
                v = v[1:-1]
            if k and k not in os.environ:
                os.environ[k] = v
    except OSError:
        pass


def read_cpu_ticks() -> list[int]:
    """读取 /proc/stat 首行原始 CPU 时间片：[total, idle, iowait, steal]。"""
    with open("/proc/stat", "r", encoding="utf-8") as f:
        nums = [int(x) for x in f.readline().split()[1:9]]
    nums.extend([0] * (8 - len(nums)))
    _, _, _, idle, iowait, _, _, steal = nums
    return [sum(nums), idle + iowait, iowait, steal]


def read_memory_kb() -> dict[str, int]:
    """读取 /proc/meminfo 原始 KiB 数值。"""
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
    """每秒采集 1 个原始点：[ts, cpu_total, cpu_idle, cpu_iowait, cpu_steal, mem_avail_kb, swap_free_kb]。"""
    c = read_cpu_ticks()
    m = read_memory_kb()
    ts = int(time.time()) if now_ts is None else now_ts
    return [ts, c[0], c[1], c[2], c[3], m["avail_kb"], m["swap_free_kb"]], m["total_kb"], m["swap_total_kb"]


def is_mount_readonly(mount_point: str = "/") -> bool:
    """读取宿主机挂载表（优先 /proc/1/mounts）判断挂载点末条记录是否为只读（ro）。

    ProtectSystem=strict 会让服务自身命名空间的 /proc/mounts 把 / 标成 ro，
    必须读 PID 1 才能反映宿主机真实状态。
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
    """读取文件系统原始字节数、inode 计数与只读状态。"""
    st = os.statvfs(path)
    fr = st.f_frsize
    return {
        "total_bytes": st.f_blocks * fr,
        "free_bytes": st.f_bfree * fr,
        "avail_bytes": st.f_bavail * fr,
        "files_total": st.f_files,
        "files_free": st.f_ffree,
        "files_avail": st.f_favail,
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
    """读取 /proc/net/dev 中指定网卡的原始累计计数器（差值与日/月累计交由 Worker 计算）。"""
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
    conn = _UnixHTTP(DOCKER_SOCK, timeout=3.0)
    try:
        conn.request("GET", path)
        r = conn.getresponse()
        body = r.read().decode("utf-8", errors="replace")
        if r.status != 200:
            raise RuntimeError(f"docker HTTP {r.status}")
        return json.loads(body)
    finally:
        conn.close()


def read_docker() -> list[dict[str, Any]]:
    """通过 Unix Socket 读取容器状态、健康度与重启计数。"""
    if not os.path.exists(DOCKER_SOCK):
        return []
    try:
        items = _docker_json("/containers/json?all=1")
    except Exception:
        return []
    res = []
    for it in items:
        names = it.get("Names") or []
        name = (names[0].lstrip("/") if names else str(it.get("Id", ""))[:12])
        state = str(it.get("State") or "unknown")
        status_text = str(it.get("Status") or "")
        health = "unhealthy" if "unhealthy" in status_text else ("healthy" if "(healthy)" in status_text else "none")
        restart_count: int | None = None
        started_at = ""
        try:
            ins = _docker_json(f"/containers/{it['Id']}/json")
            restart_count = int(ins.get("RestartCount", 0))
            st = ins.get("State") or {}
            started_at = str(st.get("StartedAt") or "")
            if isinstance(st.get("Health"), dict) and st["Health"].get("Status"):
                health = str(st["Health"]["Status"])
        except Exception:
            pass
        res.append({"name": name, "state": state, "health": health, "restart_count": restart_count, "started_at": started_at})
    return res


def read_services(names: list[str]) -> dict[str, str]:
    """批量调用 systemctl is-active 读取指定服务原始状态。"""
    if not names:
        return {}
    try:
        p = subprocess.run(["systemctl", "is-active", *names], capture_output=True, text=True, timeout=5)
        lines = [ln.strip() for ln in p.stdout.splitlines() if ln.strip()]
        return {name: (lines[i] if i < len(lines) else "unknown") for i, name in enumerate(names)}
    except Exception:
        return {name: "unknown" for name in names}


def read_certs(paths: list[str]) -> list[dict[str, Any]]:
    """通过 openssl 读取 TLS 证书原始过期 Unix 秒时间戳（剩余天数与标签交由 Worker 计算）。"""
    res = []
    for path in paths:
        if not os.path.exists(path):
            res.append({"path": path, "ok": False, "expires_at": None, "error": "missing"})
            continue
        try:
            p = subprocess.run(["openssl", "x509", "-in", path, "-noout", "-enddate"], capture_output=True, text=True, timeout=5, check=True)
            m = re.search(r"notAfter=(.+)", p.stdout.strip())
            if not m:
                raise ValueError("bad openssl output")
            ts_struct = time.strptime(m.group(1).strip(), "%b %d %H:%M:%S %Y %Z")
            res.append({"path": path, "ok": True, "expires_at": calendar.timegm(ts_struct)})
        except Exception as exc:
            res.append({"path": path, "ok": False, "expires_at": None, "error": str(exc)})
    return res


def read_oom_kill() -> int | None:
    """读取 /proc/vmstat 中的内核 oom_kill 累计计数。"""
    try:
        with open("/proc/vmstat", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("oom_kill "):
                    return int(line.split()[1])
    except (OSError, ValueError, IndexError):
        pass
    return None


def read_fd_usage() -> dict[str, int]:
    """读取 /proc/sys/fs/file-nr 原始三元组（已用/占比交由 Worker 计算）。"""
    try:
        with open("/proc/sys/fs/file-nr", "r", encoding="utf-8") as f:
            c = f.read().split()
        if len(c) >= 3:
            return {"alloc": int(c[0]), "free": int(c[1]), "max": int(c[2])}
    except (OSError, ValueError):
        pass
    return {}


def read_tcp_counts() -> dict[str, int]:
    """扫描 /proc/net/tcp{,6} 统计 ESTABLISHED / TIME_WAIT / LISTEN 连接数。"""
    counts = {"established": 0, "time_wait": 0, "listen": 0}
    mapping = {"01": "established", "06": "time_wait", "0A": "listen"}
    for path in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            with open(path, "r", encoding="utf-8") as f:
                for line in f.readlines()[1:]:
                    cols = line.split()
                    if len(cols) >= 4 and cols[3] in mapping:
                        counts[mapping[cols[3]]] += 1
        except OSError:
            continue
    return counts


def read_failed_units(limit: int = 10) -> list[str]:
    """读取 systemd 处于 failed 状态的单元名列表。"""
    try:
        p = subprocess.run(["systemctl", "--failed", "--no-legend", "--plain"], capture_output=True, text=True, timeout=5)
        return [ln.split()[0] for ln in p.stdout.splitlines() if ln.strip()][:limit]
    except Exception:
        return []


def read_probes(ports: list[str], urls: list[str], budget_sec: float = 10.0) -> list[dict[str, Any]]:
    """可选本地 TCP 端口与 HTTP(S) 探活（总时间预算保护，防阻塞上报周期）。"""
    out: list[dict[str, Any]] = []
    deadline = time.monotonic() + budget_sec
    for kind, target in [*[("tcp", p) for p in ports], *[("http", u) for u in urls]]:
        rem = deadline - time.monotonic()
        if rem <= 0.2:
            out.append({"target": target, "kind": kind, "ok": False, "latency_ms": 0, "error": "budget exceeded"})
            continue
        to = min(2.5, rem)
        t0 = time.monotonic()
        try:
            if kind == "tcp":
                host, _, port_s = target.rpartition(":")
                with socket.create_connection((host or "127.0.0.1", int(port_s)), timeout=to):
                    pass
                out.append({"target": target, "kind": "tcp", "ok": True, "latency_ms": int((time.monotonic() - t0) * 1000)})
            else:
                req = urllib.request.Request(target, headers={"User-Agent": "server-monitor-probe/1.0"})
                with urllib.request.urlopen(req, timeout=to) as resp:
                    code = resp.status
                    ok = 200 <= code < 400
                    entry: dict[str, Any] = {"target": target, "kind": "http", "ok": ok, "status": code, "latency_ms": int((time.monotonic() - t0) * 1000)}
                    if not ok:
                        entry["error"] = f"HTTP {code}"
                    out.append(entry)
        except Exception as exc:
            out.append({"target": target, "kind": kind, "ok": False, "latency_ms": int((time.monotonic() - t0) * 1000), "error": str(exc)[:80]})
    return out


def read_top_procs(limit: int = 3) -> list[list[Any]]:
    """读取 VmRSS Top N 进程原始数据：[[name, rss_kb], ...]。"""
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
    return [[name, kb] for kb, name in procs[:limit]]


def _csv_env(name: str) -> list[str]:
    return [x.strip() for x in os.environ.get(name, "").split(",") if x.strip()]


def collect_payload(
    server_id: str,
    samples: list[list[int]] | None = None,
    mem_total_kb: int = 0,
    swap_total_kb: int = 0,
) -> dict[str, Any]:
    """组装纯原始上报载荷（所有聚合、差值、单位换算与阈值判断均在 Worker 完成）。"""
    now_ts = int(time.time())
    uptime_sec = int(float(Path("/proc/uptime").read_text(encoding="utf-8").split()[0]))
    load = [float(x) for x in Path("/proc/loadavg").read_text(encoding="utf-8").split()[:3]]
    boot_id = Path("/proc/sys/kernel/random/boot_id").read_text(encoding="utf-8").strip()

    if not samples:
        s1, mem_total_kb, swap_total_kb = read_fast_sample(now_ts)
        time.sleep(0.35)
        s2, mem_total_kb, swap_total_kb = read_fast_sample()
        samples = [s1, s2]

    iface = os.environ.get("NET_IFACE", "").strip() or detect_default_iface()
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
        "network": read_net_bytes(iface),
        "oom_kill": read_oom_kill(),
        "fd": read_fd_usage(),
        "tcp": read_tcp_counts(),
        "failed_units": read_failed_units(10),
        "reboot_required": os.path.exists("/var/run/reboot-required"),
        "probes": read_probes(_csv_env("WATCH_PORTS"), _csv_env("WATCH_URLS")),
        "top_procs": read_top_procs(3),
        "docker": read_docker(),
        "services": read_services(_csv_env("WATCH_SERVICES")),
        "certs": read_certs(_csv_env("WATCH_CERTS")),
    }


def post_report(url: str, token: str, payload: dict[str, Any]) -> tuple[bool, str]:
    """仅通过 HTTPS POST 紧凑 JSON 至 Worker 上报接口。"""
    if not url.startswith("https://"):
        return False, "REPORT_URL must use https://"
    req = urllib.request.Request(
        url,
        data=json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}", "User-Agent": "server-monitor-agent/1.0"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            return 200 <= resp.status < 300, f"HTTP {resp.status} {resp.read().decode('utf-8', errors='replace')[:200]}"
    except urllib.error.HTTPError as exc:
        return False, f"HTTP {exc.code} {exc.read().decode('utf-8', errors='replace')[:200]}"
    except Exception as exc:
        return False, str(exc)


def run_daemon(server_id: str, url: str, token: str, interval: int, sample_sec: float) -> int:
    """无状态轻量常驻循环：每秒采集 1 个原始点，每 interval 秒批量上报 1 次。"""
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
                ok, info = post_report(url, token, collect_payload(server_id, batch, mem_total_kb, swap_total_kb))
                if not ok:
                    print(f"[warn] report failed: {info}", file=sys.stderr, flush=True)
            except Exception as exc:
                print(f"[warn] flush failed: {exc}", file=sys.stderr, flush=True)
            # 保留末点作为下个窗口的 CPU tick 起点（连续覆盖无盲区；流量差值由 Worker 基于 D1 基线自动补齐）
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
    ap = argparse.ArgumentParser(description="Stateless raw metrics collector for server-monitor")
    ap.add_argument("--env", type=Path, default=DEFAULT_ENV_FILE)
    ap.add_argument("--once", action="store_true", help="collect once and exit")
    ap.add_argument("--dry-run", action="store_true", help="collect once and print raw JSON without sending")
    ap.add_argument("--interval", type=int, default=60, help="report interval in seconds (default: 60)")
    ap.add_argument("--sample-sec", type=float, default=1.0, help="local raw sample interval in seconds (default: 1.0)")
    args = ap.parse_args()

    load_env_file(args.env)
    server_id = os.environ.get("SERVER_ID", "").strip() or socket.gethostname()
    url, token = os.environ.get("REPORT_URL", "").strip(), os.environ.get("REPORT_TOKEN", "").strip()
    if args.dry_run:
        print(json.dumps(collect_payload(server_id), ensure_ascii=False, indent=2))
        return 0
    if not url or not token:
        print("[error] REPORT_URL or REPORT_TOKEN missing in /etc/server-monitor.env", file=sys.stderr)
        return 2
    if args.once:
        ok, info = post_report(url, token, collect_payload(server_id))
        if not ok:
            print(f"[warn] report failed: {info}", file=sys.stderr)
            return 1
        return 0
    return run_daemon(server_id, url, token, max(10, args.interval), max(0.5, args.sample_sec))


if __name__ == "__main__":
    raise SystemExit(main())
