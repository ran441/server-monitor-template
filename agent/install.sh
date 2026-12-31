#!/usr/bin/env bash
# ==============================================================================
# server-monitor 服务器端一键安装 / 无损升级 / 卸载脚本
# 支持用法：
#   交互安装或无损升级：sudo bash ./agent/install.sh
#   强制重新修改配置：  sudo bash ./agent/install.sh --reconfigure
#   一键彻底卸载清理：  sudo bash ./agent/install.sh --uninstall
#   非交互静默安装：    sudo SERVER_ID=xxx REPORT_URL=https://... REPORT_TOKEN=xxx bash ./agent/install.sh
# ==============================================================================

# 严格模式：-e 任一命令失败即退出；-u 引用未定义变量报错；-o pipefail 管道任一环节失败即失败
set -euo pipefail

# 获取当前脚本所在绝对目录，确保从任意工作目录执行都能找到同级的 agent.py 与 systemd 文件
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# 持久化环境变量配置文件（含敏感 REPORT_TOKEN，权限 0600）
ENV_FILE="/etc/server-monitor.env"
# 脚本安装目录
INSTALL_DIR="/opt/server-monitor"

# 1. 校验执行身份：写 /opt、/etc 和注册 systemd 服务需要 root 权限
if [[ "${EUID}" -ne 0 ]]; then
  echo "[error] 请使用 sudo 运行: sudo $0 $*" >&2
  exit 1
fi

# 2. 卸载分支：先停用定时器与服务，再删除全部程序、配置与内存盘目录，最后刷新 systemd 缓存
if [[ "${1:-}" == "--uninstall" ]]; then
  echo "正在卸载 server-monitor..."
  # 停用并禁用定时器（若未安装则忽略报错）
  systemctl disable --now server-monitor.timer 2>/dev/null || true
  # 停止可能正在执行的单次采集任务
  systemctl stop server-monitor.service 2>/dev/null || true
  # 删除两个 systemd 单元文件
  rm -f /etc/systemd/system/server-monitor.timer /etc/systemd/system/server-monitor.service
  # 删除脚本安装目录、/run 内存盘目录与 /var/lib 持久化流量状态目录
  rm -rf "${INSTALL_DIR}" /run/server-monitor /var/lib/server-monitor
  # 删除含密钥的环境配置文件
  rm -f "${ENV_FILE}"
  # 重新加载 systemd 配置并清理可能残留的 failed 状态标记
  systemctl daemon-reload
  systemctl reset-failed 2>/dev/null || true
  echo "[ok] 已彻底卸载 server-monitor"
  exit 0
fi

# 3. 暂存命令行显式传入的环境变量（保证 CLI 传参优先级高于旧 /etc/server-monitor.env）
CLI_ID="${SERVER_ID:-}"
CLI_URL="${REPORT_URL:-}"
CLI_TOKEN="${REPORT_TOKEN:-}"
CLI_SVCS="${WATCH_SERVICES:-}"
CLI_CERTS="${WATCH_CERTS:-}"
CLI_IFACE="${NET_IFACE:-}"
CLI_PORTS="${WATCH_PORTS:-}"
CLI_URLS="${WATCH_URLS:-}"

# 初始化从已有配置文件解析出的默认值变量
FILE_ID=""
FILE_URL=""
FILE_TOKEN=""
FILE_SVCS=""
FILE_CERTS=""
FILE_IFACE=""
FILE_PORTS=""
FILE_URLS=""

# 若为无损升级（已有配置文件），使用逐行纯字符串拆分读取，严禁使用 `source` 以防命令注入
if [[ -f "${ENV_FILE}" ]]; then
  # `|| [[ -n "${raw}" ]]` 确保文件最后一行即使没有换行符也能被正常读入
  while IFS= read -r raw || [[ -n "${raw}" ]]; do
    # 跳过空行、注释行以及不含 '=' 的行
    [[ -z "${raw}" || "${raw}" =~ ^[[:space:]]*# || "${raw}" != *=* ]] && continue
    # 提取第一个 '=' 之前的键名
    k="${raw%%=*}"
    # 提取第一个 '=' 之后的值（保留值中可能出现的 '='）
    v="${raw#*=}"
    # 仅白名单接收已知的 8 个配置键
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

# 合并优先级：CLI 传入 > 已有配置文件 > 合理兜底默认值（SERVER_ID 默认取本机 hostname）
DEFAULT_ID="${CLI_ID:-${FILE_ID:-$(hostname)}}"
DEFAULT_URL="${CLI_URL:-${FILE_URL}}"
DEFAULT_TOKEN="${CLI_TOKEN:-${FILE_TOKEN}}"
DEFAULT_SVCS="${CLI_SVCS:-${FILE_SVCS}}"
DEFAULT_CERTS="${CLI_CERTS:-${FILE_CERTS}}"
DEFAULT_IFACE="${CLI_IFACE:-${FILE_IFACE}}"
DEFAULT_PORTS="${CLI_PORTS:-${FILE_PORTS}}"
DEFAULT_URLS="${CLI_URLS:-${FILE_URLS}}"

# 4. 交互式引导：仅当标准输入为 TTY 且缺少必填项（或显式指定 --reconfigure）时才交互询问
if [[ -t 0 && ( -z "${DEFAULT_URL}" || -z "${DEFAULT_TOKEN}" || "${1:-}" == "--reconfigure" ) ]]; then
  echo "=== server-monitor 服务器端极简配置（必填仅 3 项） ==="
  # 读取机器标识，直接回车沿用默认值
  read -r -p "1. SERVER_ID 机器标识 [${DEFAULT_ID}]: " INPUT_ID
  SERVER_ID="${INPUT_ID:-${DEFAULT_ID}}"

  # 读取 Cloudflare Worker 上报地址
  read -r -p "2. REPORT_URL 上报地址 [${DEFAULT_URL}]: " INPUT_URL
  REPORT_URL="${INPUT_URL:-${DEFAULT_URL}}"

  # 读取上报密钥：使用 -s 关闭终端回显，保护密钥不在屏幕暴露
  if [[ -n "${DEFAULT_TOKEN}" ]]; then
    read -r -s -p "3. REPORT_TOKEN 上报密钥 [回车保留已有]: " INPUT_TOKEN
    echo ""
    REPORT_TOKEN="${INPUT_TOKEN:-${DEFAULT_TOKEN}}"
  else
    read -r -s -p "3. REPORT_TOKEN 上报密钥（输入不回显）: " INPUT_TOKEN
    echo ""
    REPORT_TOKEN="${INPUT_TOKEN}"
  fi

  # 读取可选监控的 systemd 服务列表
  read -r -p "4. [可选] WATCH_SERVICES 逗号分隔服务名 [${DEFAULT_SVCS}]: " INPUT_SVCS
  WATCH_SERVICES="${INPUT_SVCS:-${DEFAULT_SVCS}}"

  # 读取可选监控的本地 TLS 证书路径列表
  read -r -p "5. [可选] WATCH_CERTS 逗号分隔证书路径 [${DEFAULT_CERTS}]: " INPUT_CERTS
  WATCH_CERTS="${INPUT_CERTS:-${DEFAULT_CERTS}}"

  # 读取可选主出口网卡名（留空自动识别默认路由网卡）
  read -r -p "6. [可选] NET_IFACE 主出口网卡名（留空自动识别） [${DEFAULT_IFACE}]: " INPUT_IFACE
  NET_IFACE="${INPUT_IFACE:-${DEFAULT_IFACE}}"

  # 读取可选本地 TCP 探活端口列表（如 127.0.0.1:8080,443）
  read -r -p "7. [可选] WATCH_PORTS 本地端口探活 [${DEFAULT_PORTS}]: " INPUT_PORTS
  WATCH_PORTS="${INPUT_PORTS:-${DEFAULT_PORTS}}"

  # 读取可选本地 HTTP(S) 健康探活 URL 列表
  read -r -p "8. [可选] WATCH_URLS 健康接口探活 [${DEFAULT_URLS}]: " INPUT_URLS
  WATCH_URLS="${INPUT_URLS:-${DEFAULT_URLS}}"
else
  # 非交互静默安装/升级模式：直接使用前面合并好的参数
  SERVER_ID="${DEFAULT_ID}"
  REPORT_URL="${DEFAULT_URL}"
  REPORT_TOKEN="${DEFAULT_TOKEN}"
  WATCH_SERVICES="${DEFAULT_SVCS}"
  WATCH_CERTS="${DEFAULT_CERTS}"
  NET_IFACE="${DEFAULT_IFACE}"
  WATCH_PORTS="${DEFAULT_PORTS}"
  WATCH_URLS="${DEFAULT_URLS}"
fi

# 5. 基础合法性检查：必填项不可为空、SERVER_ID 符合 Worker 正则、强制 https:// 并拒绝换行控制符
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

# 禁止任意配置值包含换行或回车符，防止污染 systemd EnvironmentFile= 格式
for val in "${SERVER_ID}" "${REPORT_URL}" "${REPORT_TOKEN}" "${WATCH_SERVICES}" "${WATCH_CERTS}" "${NET_IFACE}" "${WATCH_PORTS}" "${WATCH_URLS}"; do
  if [[ "${val}" == *$'\n'* || "${val}" == *$'\r'* ]]; then
    echo "[error] 配置值中禁止包含换行符或回车符。" >&2
    exit 2
  fi
done

# 6. 复制程序与 systemd 单元至系统目录并显式设定属主与权限（重复运行即无损覆盖升级）
install -d -m 0755 -o root -g root "${INSTALL_DIR}"
install -m 0755 -o root -g root "${SCRIPT_DIR}/agent.py" "${INSTALL_DIR}/agent.py"
install -m 0644 -o root -g root "${SCRIPT_DIR}/server-monitor.service" /etc/systemd/system/server-monitor.service
# 清理旧版 oneshot 定时器（若从旧版升级）
systemctl disable --now server-monitor.timer 2>/dev/null || true
rm -f /etc/systemd/system/server-monitor.timer /run/server-monitor/last.json
rmdir /run/server-monitor 2>/dev/null || true

# 7. 安全原子写入 /etc/server-monitor.env：
#    先创建同目录临时文件并立刻 chmod 0600，再写入密钥内容，最后 mv 原子替换，消除权限竞态窗口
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

# 8. 编译检查 Python 语法，先做一次 --once 即时测试上报，再启用常驻采样服务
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
echo "[ok] 已启动常驻采样服务（本地 1s 采原始样本，每 60s 批量上报 1 次至 Worker 计算）。"
