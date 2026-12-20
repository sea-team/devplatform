# Linux 一键安装入口（复用方案 B）

> 版本基线：v0.4.31 / 2026-12-19。
> 面向**在 Linux 目标机本地执行**的场景：不需要另一台 Windows 机器、不需要 SSH 部署端、
> 不需要 Docker。方案 B（`docs/LOW-END-DEPLOY-B.md`）是「从本机 SSH 到目标机部署」，
> 本入口是「在目标机上一条命令装好」，两者共用同一套运行时引导策略。

---

## 0. 一条命令

在目标 Linux 机器上执行：

```bash
curl -fsSL https://github.com/sea-team/devplatform/releases/latest/download/install-linux.sh | sh
```

或先下载再执行（便于审阅/离线）：

```bash
sh install-linux.sh
```

脚本会：探测 OS / CPU / libc → 复用或**自动引导 Node ≥ 20** → 下载 `devplatform-dist.zip`
→ 解压 → 用 `node bundle.cjs` 以 systemd（或 nohup）启动 → 健康检查 → 打印控制台地址。
**不装 Docker、不装 Gitea / OpenList / 在线 IDE**，与精简部署口径一致。

---

## 1. 复用了方案 B 的什么

| 复用点 | 来源 | 说明 |
|---|---|---|
| 平台识别口径 | `scripts/node-runtime.js` 的 `normalizeOs` / `normalizeArch` | `uname -s/-m` → `linux/glibc/arm64` 这类 key，同一套映射 |
| **Node 二进制矩阵** | 同模块 `AUTO_ARTIFACTS` | 由 `scripts/gen-install-linux.js` 生成 shell 的 `case` 分支，**单一数据源** |
| 默认版本 / 下载源 | `DEFAULT_NODE_VERSION` / `DEFAULT_MIRROR` | 默认 `v22.22.3` / `https://nodejs.org/dist` |
| 引导策略语义 | `bootstrapScript` | 幂等复用已有运行时、`/tmp` 缓存压缩包、`NODE_*_FAIL` 显式报错 |
| 开关与降级 | `DP_BOOTSTRAP_NODE` | 设为 `0` 退回方案 A 行为（要求手工装 Node 或 Docker） |
| 启动方式 | `startOnHost` | systemd 优先，否则 nohup；自动引导的 Node 不污染系统 PATH |
| 一致性守卫 | `scripts/smoke-install-linux.js` | 65 项断言，含生成器比对与 `sh -n` 语法检查 |

`install-linux.sh` 由 `scripts/install-linux.sh.tpl` 模板生成，**请勿直接编辑**；
改策略请改 `node-runtime.js`，再执行 `node scripts/gen-install-linux.js`。

---

## 2. 平台矩阵

与方案 B 完全一致，覆盖 6 种可自动引导的 Linux 组合：

| OS / libc / 架构 | Node 官方包 | 启动 |
|---|---|---|
| Linux glibc x64 | `linux-x64.tar.xz` | systemd / nohup |
| Linux glibc arm64 | `linux-arm64.tar.xz` | systemd / nohup |
| Linux glibc armv7l | `linux-armv7l.tar.xz` | systemd / nohup |
| Linux glibc ppc64le / s390x | 对应 `.tar.xz` | systemd / nohup |
| Linux musl x64 | `linux-x64-musl.tar.xz` | systemd / nohup |
| Linux musl arm64 / BSD / 未知 | **明确报错** | 官方无 `linux-arm64-musl` 包，给出换 glibc / 包管理器 / Docker 三条路径 |

macOS、Windows、Android/Termux 不会假装支持，各自指向方案 B 中对应的正确路径
（`auto` / 官方 Windows 分发 / `pkg install -y nodejs`）。

---

## 3. 环境变量

| 变量 | 默认 | 用途 |
|---|---|---|
| `DP_TARGET` | `/data/platform` | 安装根目录（数据/工作区/运行时/程序都在其下） |
| `DP_NODE_VERSION` | `v22.22.3` | 换 Node 版本（须 `vX.Y.Z`） |
| `DP_NODE_MIRROR` | `https://nodejs.org/dist` | 换 Node 下载源，国内可用 `https://npmmirror.com/mirrors/node` |
| `DP_DIST_URL` | Release latest 的 `devplatform-dist.zip` | 换组件包地址（内网镜像） |
| `DP_DIST_FILE` | 空 | **本地组件包路径**，设置后完全离线安装 |
| `DP_PORT` | `9000` | 控制台端口 |
| `DP_BOOTSTRAP_NODE` | `1` | 设 `0` 关闭自动引导，回到方案 A 行为 |
| `DP_NO_START` | `0` | 设 `1` 只安装不启动（便于预置/测试） |

离线 / 内网示例：

```bash
DP_DIST_FILE=/mnt/usb/devplatform-dist.zip \
DP_NODE_MIRROR=https://npmmirror.com/mirrors/node \
DP_DIST_URL=http://intranet/dist/devplatform-dist.zip \
sh install-linux.sh
```

> 若目标机已有 Node ≥ 20，脚本直接复用系统 Node，不下载任何运行时。

---

## 4. 安装后

| 项 | 位置 / 命令 |
|---|---|
| 控制台 | `http://<本机IP>:9000` |
| 程序 | `$DP_TARGET/dist`（`bundle.cjs` / `public/` / `appstore/` / `release.json`） |
| 数据 / 工作区 | `$DP_TARGET/data`、`$DP_TARGET/workspace` |
| 运行时 | `$DP_TARGET/runtime`（仅自动引导时生成） |
| 初始管理员密码 | `$DP_TARGET/data/initial-admin.txt` |
| 停止 | `systemctl stop devplatform`；nohup 方式 `pkill -f '<dist>/bundle.cjs'` |
| 日志 | `$DP_TARGET/data/server.log`（nohup）/ `journalctl -u devplatform`（systemd） |
| 手动启动 | `cd $DP_TARGET/dist && PORT=9000 DATA_DIR=$DP_TARGET/data WORKSPACE_DIR=$DP_TARGET/workspace node bundle.cjs` |

**集成服务按需接入**：Gitea / OpenList / 在线 IDE 不随本入口安装。装好平台后，
在控制台「OpenList 连接」页填地址并激活（`/api/openlist/connections/:id/activate`），
或把地址与 Token 填进 `$DP_TARGET/.env` 后完全重启平台（reload 不重读配置）。

---

## 5. 小硬件（如泰奇猫 TQC-A01）适配

Cortex-A53 / 1GB / 8GB eMMC / 外挂 SMB 的建议：

- `DP_TARGET` 指向 **eMMC 本地目录**（如 `/opt/devplatform`），不要把 `data/` 架在 SMB 上——
  平台状态集中在 `state.json`，每次全量序列化 + 原子 rename + `chmod 600`，网络盘上慢且语义不可靠。
- 平台核心实测约 17 MiB，`bundle.cjs` 零依赖启动，1GB 内存足够跑控制台；
  瓶颈是集成服务与容器内构建，本入口正好都不启用。
- SMB 只作为平台里「被管理的存储连接」挂载访问。
- 若系统是 musl + arm64（官方无对应 Node 包），换 Armbian/Debian glibc 系统，或先装 Node ≥ 20
  再运行（脚本会自动复用系统 Node，跳过下载）。

---

## 6. 验证与排障

```bash
# 生成器一致性 + 65 项静态断言 + sh -n
node scripts/smoke-install-linux.js

# 重新生成（改了 node-runtime.js 后必须执行）
node scripts/gen-install-linux.js

# 只安装不启动，检查产物
DP_NO_START=1 DP_DIST_FILE=/path/devplatform-dist.zip sh install-linux.sh
```

| 现象 | 原因 / 处理 |
|---|---|
| `NODE_DOWNLOAD_FAIL` | Node 源不可达，用 `DP_NODE_MIRROR` 换源或 `DP_DIST_FILE` 之外的离线预置 Node |
| `DIST_DOWNLOAD_FAIL` | 组件包地址不通，用 `DP_DIST_URL` 换源或 `DP_DIST_FILE` 本地投喂 |
| `DIST_INVALID` | 组件包不完整，重新下载；Release 的 `SHA256SUMS.txt` 可核对 |
| `DIST_EXTRACT_FAIL` | 缺 `unzip`/`busybox`/`python3`，装其一即可 |
| 反斜杠路径警告 | `devplatform-dist.zip` 由 Windows 侧 .NET ZipFile 生成，Info-ZIP 会自动转换；脚本已做结构校验与 python3 兜底 |
| `HEALTH_FAIL` | 看 `$DP_TARGET/data/server.log` 或 `journalctl -u devplatform`；确认 9000 端口未被占用 |
| 平台显示集成服务离线 | 预期行为，本入口不装集成服务，见第 4 节 |

---

## 7. 与方案 A / B 的关系

| | 方案 A | 方案 B | 本入口 |
|---|---|---|---|
| 执行位置 | 本机 + 目标机 | 本机（SSH 到目标机） | **目标机本地** |
| 命令数 | 2（装 Node + deploy） | 1（deploy） | 1（curl \| sh） |
| 依赖 | 需先手工装 Node | 需 SSH + 已登记服务器 | 只需 `sh`/`curl`/`tar` |
| 平台覆盖 | aarch64 Linux 手工步骤 | win/linux/mac/安卓 分级 | Linux glibc/musl 自动引导 |
| 适用 | 先验证可用性 | 多机批量远程部署 | 单机自助安装 / 无部署端 |

三者共用 `node-runtime.js` 的策略矩阵，可并存。
