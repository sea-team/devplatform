#!/bin/sh
# DevPlatform · Linux 一键安装入口（复用方案 B 的跨平台运行时引导）
# ---------------------------------------------------------------------------
# 本文件由 scripts/gen-install-linux.js 从 scripts/node-runtime.js 的
# AUTO_ARTIFACTS 矩阵生成，请勿直接编辑；改策略请改 node-runtime.js 后重新生成。
#
# 用法（在目标 Linux 机器上执行，一条命令）：
#   curl -fsSL https://github.com/sea-team/devplatform/releases/latest/download/install-linux.sh | sh
# 或本地执行：
#   sh install-linux.sh
#
# 做什么：探测 OS/CPU/libc → 复用或自动引导 Node >= 20（方案 B 策略）
#        → 下载/解压 devplatform-dist.zip → 用 node bundle.cjs 以 systemd/nohup 启动。
# 不装 Docker、不装 Gitea/OpenList/code-server；这些是可选集成服务，装好平台后
# 在控制台「OpenList 连接」等页面按需接入（与方案 A/B 的精简部署一致）。
# ---------------------------------------------------------------------------
set -eu

say() { printf '[install] %s\n' "$*"; }
die() { printf '[install] 失败：%s\n' "$*" >&2; exit 1; }

NODE_VERSION="${DP_NODE_VERSION:-v22.22.3}"
NODE_MIRROR="${DP_NODE_MIRROR:-https://nodejs.org/dist}"
DIST_URL="${DP_DIST_URL:-https://github.com/sea-team/devplatform/releases/latest/download/devplatform-dist.zip}"
DIST_FILE="${DP_DIST_FILE:-}"
PORT="${DP_PORT:-9000}"
TARGET="${DP_TARGET:-/data/platform}"
BOOTSTRAP="${DP_BOOTSTRAP_NODE:-1}"
NO_START="${DP_NO_START:-0}"

# ---- 1) 平台探测（口径与 node-runtime.js 的 normalizeOs/normalizeArch 一致）----
UNAME_S=$(uname -s 2>/dev/null || echo unknown)
UNAME_M=$(uname -m 2>/dev/null || echo unknown)
case "$UNAME_S" in
  Linux) OS=linux ;;
  Darwin) die "检测到 macOS：本入口只用于 Linux。macOS 请用方案 B 的 remote.js deploy（auto 策略）" ;;
  *) die "不支持的系统 $UNAME_S。Windows 请用 devplatform.exe / INSTALL.bat；Android/Termux 请用方案 B 的 pkg 分支" ;;
esac

# Termux / Android 不是本入口的目标（方案 B 里走 pkg install -y nodejs）。
case "${PREFIX:-}" in
  *com.termux*) die "检测到 Termux/Android：请用方案 B 的 remote.js deploy（pkg 策略），本脚本面向 glibc/musl Linux" ;;
esac

case "$UNAME_M" in
  x86_64|amd64|x64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  armv7l|armv6l|armhf|arm) ARCH=armv7l ;;
  i386|i486|i586|i686|x86) ARCH=x86 ;;
  ppc64le) ARCH=ppc64le ;;
  s390x) ARCH=s390x ;;
  *) ARCH=unknown ;;
esac

# musl libc（Alpine 等）单独判定，官方无 linux-arm64-musl 包。
if ldd --version 2>&1 | grep -qi musl || ls /lib/ld-musl-* >/dev/null 2>&1; then
  LIBC=musl
else
  LIBC=glibc
fi

KEY="$OS/$LIBC/$ARCH"
# ---- 由方案 B 的 AUTO_ARTIFACTS 矩阵生成（勿手改）----
case "$KEY" in
  linux/glibc/arm64  ) SUFFIX=linux-arm64; EXT=tar.xz ;;
  linux/glibc/armv7l ) SUFFIX=linux-armv7l; EXT=tar.xz ;;
  linux/glibc/ppc64le) SUFFIX=linux-ppc64le; EXT=tar.xz ;;
  linux/glibc/s390x  ) SUFFIX=linux-s390x; EXT=tar.xz ;;
  linux/glibc/x64    ) SUFFIX=linux-x64; EXT=tar.xz ;;
  linux/musl/x64     ) SUFFIX=linux-x64-musl; EXT=tar.xz ;;
  *)
    die "平台 $KEY 没有对应的 Node 官方预编译包（官方不提供 linux-arm64-musl 等）。可选：① 换 glibc 系统（Debian/Armbian）；② 用系统包管理器装 Node >= 20；③ 安装 Docker 后走容器方式"
    ;;
esac
# ---- 矩阵结束 ----

INIT=$(cat /proc/1/comm 2>/dev/null || echo unknown)
say "平台：$UNAME_S / $UNAME_M ($KEY) · Node 包：node-$NODE_VERSION-$SUFFIX.$EXT · init：$INIT"

# ---- 2) Node 运行时引导（与方案 B bootstrapScript 同语义：幂等、/tmp 缓存、失败显式报错）----
RUNTIME="$TARGET/runtime"
NODE=""
node_ok() { "$1" -v 2>/dev/null | grep -qE '^v(2[0-9]|[3-9][0-9])\.'; }

if command -v node >/dev/null 2>&1 && node_ok "$(command -v node)"; then
  NODE=$(command -v node)
  say "[1/4] 复用系统 Node $($NODE -v)：$NODE"
elif [ -x "$RUNTIME/bin/node" ] && node_ok "$RUNTIME/bin/node"; then
  NODE="$RUNTIME/bin/node"
  say "[1/4] 复用已引导的运行时 $($NODE -v)"
elif [ "$BOOTSTRAP" = "0" ]; then
  die "未发现 Node >= 20 且 DP_BOOTSTRAP_NODE=0（方案 A 行为）：请先手工安装 Node >= 20 或安装 Docker"
else
  ARCHIVE="node-$NODE_VERSION-$SUFFIX.$EXT"
  URL="$NODE_MIRROR/$NODE_VERSION/$ARCHIVE"
  say "[1/4] 引导 Node 运行时：$URL"
  mkdir -p "$RUNTIME" /tmp
  if [ ! -f "/tmp/$ARCHIVE" ]; then
    curl -fsSL --max-time 300 -o "/tmp/$ARCHIVE" "$URL" || die "NODE_DOWNLOAD_FAIL：无法下载 $URL（可用 DP_NODE_MIRROR 换源）"
  fi
  if [ "$EXT" = "tar.gz" ]; then TARFLAG=-xzf; else TARFLAG=-xJf; fi
  tar "$TARFLAG" "/tmp/$ARCHIVE" -C "$RUNTIME" --strip-components=1 || die "NODE_EXTRACT_FAIL"
  NODE="$RUNTIME/bin/node"
  node_ok "$NODE" || die "NODE_BOOTSTRAP_FAIL：运行时无法执行（架构或 libc 不匹配）"
  say "      NODE_READY: $($NODE -v)"
fi

# ---- 3) 组件包（Release 的 devplatform-dist.zip；支持本地离线投喂）----
DIST="$TARGET/dist"
mkdir -p "$DIST" "$TARGET/data" "$TARGET/workspace"
if [ -n "$DIST_FILE" ]; then
  [ -f "$DIST_FILE" ] || die "DP_DIST_FILE 指定的组件包不存在：$DIST_FILE"
  ZIP="$DIST_FILE"
  say "[2/4] 使用本地组件包：$ZIP"
else
  ZIP="/tmp/devplatform-dist.zip"
  say "[2/4] 下载组件包：$DIST_URL"
  curl -fsSL --max-time 300 -o "$ZIP" "$DIST_URL" || die "DIST_DOWNLOAD_FAIL：无法下载组件包（可用 DP_DIST_FILE 离线投喂 / DP_DIST_URL 换源）"
fi

# Windows 上用 .NET ZipFile 生成的 zip 条目路径用反斜杠；Info-ZIP unzip 会自动转换
# 并给出警告（退出码 1），python3 / busybox 则不会。统一做一次结构校验与修复。
if command -v unzip >/dev/null 2>&1; then
  unzip -oq "$ZIP" -d "$DIST" || true
elif command -v busybox >/dev/null 2>&1 && busybox unzip -h >/dev/null 2>&1; then
  busybox unzip -oq "$ZIP" -d "$DIST" || true
elif command -v python3 >/dev/null 2>&1; then
  python3 - "$ZIP" "$DIST" <<'PY' || die "DIST_EXTRACT_FAIL"
import sys, zipfile, os
z, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(z) as f:
    for info in f.infolist():
        rel = info.filename.replace('\\', '/')
        dest = os.path.join(out, rel)
        if info.is_dir() or rel.endswith('/'):
            os.makedirs(dest, exist_ok=True); continue
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with f.open(info) as src, open(dest, 'wb') as dst:
            dst.write(src.read())
PY
else
  die "DIST_EXTRACT_FAIL：缺少 unzip / busybox / python3，无法解压组件包"
fi

# 若解压器未把反斜杠条目转成目录树，用 python3 依据组件包重建一次。
if [ ! -d "$DIST/appstore" ] && command -v python3 >/dev/null 2>&1; then
  python3 - "$ZIP" "$DIST" <<'PY' || true
import sys, zipfile, os
z, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(z) as f:
    for info in f.infolist():
        rel = info.filename.replace('\\', '/')
        if not rel or rel.endswith('/'): continue
        dest = os.path.join(out, rel)
        if os.path.isdir(dest): continue
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        if not os.path.exists(dest):
            with f.open(info) as src, open(dest, 'wb') as dst:
                dst.write(src.read())
PY
fi

[ -f "$DIST/bundle.cjs" ] || die "DIST_INVALID：组件包缺少 bundle.cjs"
[ -f "$DIST/public/index.html" ] || die "DIST_INVALID：组件包缺少 public/index.html"
[ -f "$DIST/release.json" ] || die "DIST_INVALID：组件包缺少 release.json"
VERSION=$(grep -o '"version"[[:space:]]*:[[:space:]]*"[^"]*"' "$DIST/release.json" | head -1 | sed 's/.*"\([^"]*\)"$/\1/')
say "[3/4] 组件包就绪：v${VERSION:-unknown}（$DIST）"

# 数据目录权限（尽力而为，SMB 等网络盘上可能不生效）。
chmod 700 "$TARGET/data" 2>/dev/null || true
[ -f "$TARGET/.env" ] || : > "$TARGET/.env"
chmod 600 "$TARGET/.env" 2>/dev/null || true

if [ "$NO_START" = "1" ]; then
  say "[4/4] DP_NO_START=1，跳过启动（仅安装）"
  say "完成。手动启动：cd $DIST && PORT=$PORT DATA_DIR=$TARGET/data WORKSPACE_DIR=$TARGET/workspace $NODE bundle.cjs"
  exit 0
fi

# ---- 4) 启动（与方案 B startOnHost 一致：systemd 优先，否则 nohup）----
ENV_VARS="PORT=$PORT DATA_DIR=$TARGET/data WORKSPACE_DIR=$TARGET/workspace"
start_nohup() {
  pkill -f "$DIST/bundle.cjs" 2>/dev/null || true
  # shellcheck disable=SC2086
  (cd "$DIST" && $ENV_VARS nohup "$NODE" bundle.cjs >> "$TARGET/data/server.log" 2>&1 &)
  say "      已以 nohup 启动，日志：$TARGET/data/server.log"
}

if [ "$INIT" = "systemd" ] && command -v systemctl >/dev/null 2>&1 && [ -w /etc/systemd/system ]; then
  UNIT="/etc/systemd/system/devplatform.service"
  say "[4/4] 注册并启动 systemd 服务"
  cat > "$UNIT" <<UNIT
[Unit]
Description=DevPlatform Unified Console
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$DIST
Environment="PATH=$(dirname "$NODE"):/usr/local/bin:/usr/bin:/bin"
Environment=PORT=$PORT
Environment=DATA_DIR=$TARGET/data
Environment=WORKSPACE_DIR=$TARGET/workspace
ExecStart=$NODE $DIST/bundle.cjs
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable devplatform >/dev/null 2>&1 || true
  systemctl restart devplatform
  sleep 2
  systemctl is-active devplatform || die "systemd 服务未成功启动，请查看 journalctl -u devplatform"
else
  say "[4/4] 以 nohup 后台启动（非 systemd 或非 root 环境）"
  start_nohup
fi

# ---- 5) 健康检查 ----
OK=0
i=0
while [ "$i" -lt 20 ]; do
  if curl -fsS --max-time 3 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then OK=1; break; fi
  i=$((i + 1))
  sleep 1
done
[ "$OK" = "1" ] || die "HEALTH_FAIL：启动后 20 秒内 http://127.0.0.1:$PORT/api/health 未就绪，请查看 $TARGET/data/server.log"

say "完成 ✔ 控制台：http://<本机IP>:$PORT"
[ -f "$TARGET/data/initial-admin.txt" ] && say "      初始管理员密码见 $TARGET/data/initial-admin.txt"
say "      停止：systemctl stop devplatform（nohup 方式用 pkill -f '$DIST/bundle.cjs'）"
say "      数据：$TARGET/data  工作区：$TARGET/workspace  运行时：$RUNTIME"
