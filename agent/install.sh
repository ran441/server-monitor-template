#!/usr/bin/env bash
# ==============================================================================
# server-monitor 服务器端一键安装 / 重配 / 卸载脚本（第一版）
# 支持用法：
#   交互安装或覆盖更新：sudo bash ./agent/install.sh
#   强制重新修改配置：  sudo bash ./agent/install.sh --reconfigure
#   一键彻底卸载清理：  sudo bash ./agent/install.sh --uninstall
#   非交互静默安装：    sudo SERVER_ID=xxx REPORT_URL=https://... REPORT_TOKEN=xxx bash ./agent/install.sh
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="/etc/server-monitor.env"
INSTALL_DIR="/opt/server-monitor"

# 1. 校验 root 权限
if [[ "${EUID}" -ne 0 ]]; then
  echo "[error] 请使用 sudo 运行: sudo $0 $*" >&2
  exit 1
fi

# 2. 卸载分支（Agent 无持久化状态文件，仅清理程序、服务单元与环境配置）
if [[ "${1:-}" == "--uninstall" ]]; then
  echo "正在卸载 server-monitor..."
  systemctl disable --now server-monitor.service 2>/dev/null || true
  rm -f /etc/systemd/system/server-monitor.service
  rm -rf "${INSTALL_DIR}"
  rm -f "${ENV_FILE}"
  systemctl daemon-reload
  systemctl reset-failed 2>/dev/null || true
  echo "[ok] 已彻底卸载 server-monitor"
  exit 0
fi

# 3. 暂存命令行显式传入的环境变量（CLI 传参优先级高于已有 /etc/server-monitor.env）
CLI_ID="${SERVER_ID:-}"
CLI_URL="${REPORT_URL:-}"
CLI_TOKEN="${REPORT_TOKEN:-}"
CLI_SVCS="${WATCH_SERVICES:-}"
CLI_CERTS="${WATCH_CERTS:-}"
CLI_IFACE="${NET_IFACE:-}"
CLI_PORTS="${WATCH_PORTS:-}"
CLI_URLS="${WATCH_URLS:-}"

FILE_ID=""
FILE_URL=""
FILE_TOKEN=""
FILE_SVCS=""
FILE_CERTS=""
FILE_IFACE=""
FILE_PORTS=""
FILE_URLS=""

# 逐行安全解析已有配置文件（严禁 source 防注入）
if [[ -f "${ENV_FILE}" ]]; then
  while IFS= read -r raw || [[ -n "${raw}" ]]; do
    [[ -z "${raw}" || "${raw}" =~ ^[[:space:]]*# || "${raw}" != *=* ]] && continue
    k="${raw%%=*}"
    v="${raw#*=}"
    case "${k}" in
      SERVER_ID) FILE_ID="${v}" ;;
      REPORT_URL) FILE_URL="${v}" ;;
      REPORT_TOKEN) FILE_TOKEN="${v}" ;;
      WATCH_SERVICES) FILE_SVCS="${v}" ;;
      WATCH_CERTS) FILE_CERTS="${v}" ;;
      NET_IFACE) FILE_IFACE="${v}" ;;
      WATCH_PORTS) FILE_PORTS="${v}" ;;
      WATCH_URLS) FILE_URLS="${v}" ;;
    esac
  done < "${ENV_FILE}"
fi

DEFAULT_ID="${CLI_ID:-${FILE_ID:-$(hostname)}}"
DEFAULT_URL="${CLI_URL:-${FILE_URL}}"
DEFAULT_TOKEN="${CLI_TOKEN:-${FILE_TOKEN}}"
DEFAULT_SVCS="${CLI_SVCS:-${FILE_SVCS}}"
DEFAULT_CERTS="${CLI_CERTS:-${FILE_CERTS}}"
DEFAULT_IFACE="${CLI_IFACE:-${FILE_IFACE}}"
DEFAULT_PORTS="${CLI_PORTS:-${FILE_PORTS}}"
DEFAULT_URLS="${CLI_URLS:-${FILE_URLS}}"

# 4. 交互式引导：仅当 TTY 且缺少必填项（或 --reconfigure）时询问
if [[ -t 0 && ( -z "${DEFAULT_URL}" || -z "${DEFAULT_TOKEN}" || "${1:-}" == "--reconfigure" ) ]]; then
  echo "=== server-monitor 服务器端极简配置（必填仅 3 项） ==="
  read -r -p "1. SERVER_ID 机器标识 [${DEFAULT_ID}]: " INPUT_ID
  SERVER_ID="${INPUT_ID:-${DEFAULT_ID}}"

  read -r -p "2. REPORT_URL 上报地址 [${DEFAULT_URL}]: " INPUT_URL
  REPORT_URL="${INPUT_URL:-${DEFAULT_URL}}"

  if [[ -n "${DEFAULT_TOKEN}" ]]; then
    read -r -s -p "3. REPORT_TOKEN 上报密钥 [回车保留已有]: " INPUT_TOKEN
    echo ""
    REPORT_TOKEN="${INPUT_TOKEN:-${DEFAULT_TOKEN}}"
  else
    read -r -s -p "3. REPORT_TOKEN 上报密钥（输入不回显）: " INPUT_TOKEN
    echo ""
    REPORT_TOKEN="${INPUT_TOKEN}"
  fi

  read -r -p "4. [可选] WATCH_SERVICES 逗号分隔服务名 [${DEFAULT_SVCS}]: " INPUT_SVCS
  WATCH_SERVICES="${INPUT_SVCS:-${DEFAULT_SVCS}}"

  read -r -p "5. [可选] WATCH_CERTS 逗号分隔证书路径 [${DEFAULT_CERTS}]: " INPUT_CERTS
  WATCH_CERTS="${INPUT_CERTS:-${DEFAULT_CERTS}}"

  read -r -p "6. [可选] NET_IFACE 主出口网卡名（留空自动识别） [${DEFAULT_IFACE}]: " INPUT_IFACE
  NET_IFACE="${INPUT_IFACE:-${DEFAULT_IFACE}}"

  read -r -p "7. [可选] WATCH_PORTS 本地端口探活 [${DEFAULT_PORTS}]: " INPUT_PORTS
  WATCH_PORTS="${INPUT_PORTS:-${DEFAULT_PORTS}}"

  read -r -p "8. [可选] WATCH_URLS 健康接口探活 [${DEFAULT_URLS}]: " INPUT_URLS
  WATCH_URLS="${INPUT_URLS:-${DEFAULT_URLS}}"
else
  SERVER_ID="${DEFAULT_ID}"
  REPORT_URL="${DEFAULT_URL}"
  REPORT_TOKEN="${DEFAULT_TOKEN}"
  WATCH_SERVICES="${DEFAULT_SVCS}"
  WATCH_CERTS="${DEFAULT_CERTS}"
  NET_IFACE="${DEFAULT_IFACE}"
  WATCH_PORTS="${DEFAULT_PORTS}"
  WATCH_URLS="${DEFAULT_URLS}"
fi

# 5. 参数合法性校验
if [[ -z "${REPORT_URL}" || -z "${REPORT_TOKEN}" ]]; then
  echo "[error] REPORT_URL 和 REPORT_TOKEN 不能为空。" >&2
  exit 2
fi
if [[ ! "${SERVER_ID}" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; then
  echo "[error] SERVER_ID 仅允许字母、数字、点、下划线、短横线（1~64 位）: ${SERVER_ID}" >&2
  exit 2
fi
if [[ "${REPORT_URL}" != https://* ]]; then
  echo "[error] REPORT_URL 必须以 https:// 开头。" >&2
  exit 2
fi
for val in "${SERVER_ID}" "${REPORT_URL}" "${REPORT_TOKEN}" "${WATCH_SERVICES}" "${WATCH_CERTS}" "${NET_IFACE}" "${WATCH_PORTS}" "${WATCH_URLS}"; do
  if [[ "${val}" == *$'\n'* || "${val}" == *$'\r'* ]]; then
    echo "[error] 配置值中禁止包含换行符或回车符。" >&2
    exit 2
  fi
done

# 6. 安装采集脚本与 systemd 服务单元
install -d -m 0755 -o root -g root "${INSTALL_DIR}"
install -m 0755 -o root -g root "${SCRIPT_DIR}/agent.py" "${INSTALL_DIR}/agent.py"
install -m 0644 -o root -g root "${SCRIPT_DIR}/server-monitor.service" /etc/systemd/system/server-monitor.service

# 7. 原子写入 0600 环境配置文件（先 chmod 再写内容防竞态）
TMP_ENV="$(mktemp /etc/.server-monitor.env.XXXXXX)"
chmod 0600 "${TMP_ENV}"
cat > "${TMP_ENV}" <<EOF
SERVER_ID=${SERVER_ID}
REPORT_URL=${REPORT_URL}
REPORT_TOKEN=${REPORT_TOKEN}
WATCH_SERVICES=${WATCH_SERVICES}
WATCH_CERTS=${WATCH_CERTS}
NET_IFACE=${NET_IFACE}
WATCH_PORTS=${WATCH_PORTS}
WATCH_URLS=${WATCH_URLS}
EOF
chown root:root "${TMP_ENV}"
mv "${TMP_ENV}" "${ENV_FILE}"

# 8. 校验语法、即时测试一次上报并启动无状态常驻采集服务
python3 -m py_compile "${INSTALL_DIR}/agent.py"
systemctl daemon-reload
echo "[ok] 安装完成！正在执行首次测试上报..."
if /usr/bin/python3 "${INSTALL_DIR}/agent.py" --once; then
  echo "[ok] 首次上报成功！"
else
  echo "[warn] 首次上报返回非 0，请检查 /etc/server-monitor.env 与网络连通性。" >&2
fi
systemctl enable --now server-monitor.service
systemctl restart server-monitor.service
echo "[ok] 已启动无状态常驻采样服务（1s 采原始点，60s 批量上报至 Worker 计算）。"
