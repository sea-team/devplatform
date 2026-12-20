# 跨平台运行时引导（方案 B · 一条命令部署）

> 方案 A（`docs/LOW-END-DEPLOY-A.md`）需要「先手工装 Node，再 deploy」两条命令。
> 方案 B 把第一步自动化：目标机**无 Node ≥20、无 Docker** 时，`remote.js deploy`
> 会按 OS / CPU 架构自动获取 Node 运行时，再走源码直跑，部署收敛成一条命令。
>
> **支持处理覆盖 win / linux / mac / 安卓(Termux) 四大类**，并按各自可行性分级处理
> （自动下载 / 包管理器 / 官方分发替代 / 明确不支持），不做"只认 arm64"的硬编码。
>
> 版本基线：v0.4.31 / 2026-12-19。

---

## 0. 改了什么

| 文件 | 改动 |
|---|---|
| `scripts/node-runtime.js` | **新增**。零依赖纯函数模块：平台识别 + Node 运行时获取策略 + 生成引导脚本 |
| `scripts/remote.js` | 兜底分支从「抛错」改为「调用引导」；探测提前到解压前；`startOnHost`/`unitFile` 支持自定义 node 路径与 PATH；`bootstrapRemote` 用最终 target |
| `scripts/smoke-node-runtime.js` | **新增**。62 项冒烟，覆盖全平台矩阵 |
| `platform/package.json` | `check` 清单登记两个新脚本 |
| `docs/LOW-END-DEPLOY-B.md` | 本文 |

**未改动**：平台核心代码、前端、`server.js`、路由、缓存戳、发布流程；现有
「Node ≥20 → systemd/nohup」与「有 Docker → 单容器」两条路径行为完全不变。

---

## 1. 一条命令

```bash
cd "C:/Users/n/WorkBuddy/2026-11-06-15-27-51/devplatform" && \
MSYS_NO_PATHCONV=1 DEPLOY_DIR=/data/platform node scripts/remote.js deploy <HOST>
```

前提与方案 A 相同：目标机已在平台「服务器」页登记（`s.host` 精确匹配）、SSH 可达、
9000 端口空闲。`<HOST>` 换成登记时的 IP。

部署日志会新增这样的输出：

```
▶ 探测运行时
ℹ 无 Node >= 20 且无 Docker，启用跨平台运行时引导（方案 B）
▶ 探测目标机平台
▶ 平台：Linux / ARM64 · 策略：自动下载官方 linux-arm64.tar.xz
  将 https://nodejs.org/dist/v22.22.3/node-v22.22.3-linux-arm64.tar.xz 解压到 /data/platform/runtime，随后以 systemd 方式源码直跑。
▶ 引导 Node 运行时 (自动下载官方 linux-arm64.tar.xz)
NODE_READY: v22.22.3
✔ Node 运行时就绪：/data/platform/runtime/bin/node，使用 systemd/nohup 方式
```

---

## 2. 平台策略表（核心：不只 arm64）

`uname -s` / `uname -m` + Termux / musl / systemd 特征 → 平台 → 策略：

| OS | 架构 | 策略 | Node 包 / 方式 | 启动 |
|---|---|---|---|---|
| **Linux** (glibc) | x64 | `auto` 自动下载 | `linux-x64.tar.xz` | systemd / nohup |
| **Linux** (glibc) | arm64 | `auto` 自动下载 | `linux-arm64.tar.xz` | systemd / nohup |
| **Linux** (glibc) | armv7l | `auto` 自动下载 | `linux-armv7l.tar.xz` | systemd / nohup |
| **Linux** (glibc) | ppc64le / s390x | `auto` 自动下载 | 对应 `.tar.xz` | systemd / nohup |
| **Linux** (musl) | x64 | `auto` 自动下载 | `linux-x64-musl.tar.xz` | systemd / nohup |
| **Linux** (musl) | arm64 | `unsupported` 明确提示 | 官方无 `linux-arm64-musl` 包 | 建议换 glibc 系统 / 包管理器 / Docker |
| **macOS** | x64 | `auto` 自动下载 | `darwin-x64.tar.gz` | nohup |
| **macOS** | arm64 | `auto` 自动下载 | `darwin-arm64.tar.gz` | nohup |
| **Android / Termux** | 任意 | `pkg` 包管理器 | `pkg install -y nodejs` | nohup，目录改到 `$HOME/devplatform` |
| **Windows** | x64 / x86 / arm64 | `manual` 官方分发 | 给出 `win-*.zip` 地址 + `devplatform.exe` / `INSTALL.bat` 指引 | 不走 SSH 自动部署 |
| BSD / 未知 | — | `unsupported` 明确提示 | 手工装 Node ≥20 或 Docker | — |

### 为什么 Windows 是 `manual`

`remote.js deploy` 的所有远程命令都基于 **POSIX shell**（`uname`、`tar`、`curl`、
`systemctl`、`/data/platform` 绝对路径），而 Windows 的 SSH 默认 shell 是
cmd/PowerShell，这套命令无法直接执行。因此不假装能 SSH 自动部署，而是明确指向
平台已有的**官方 Windows 分发链**（README §18）：`devplatform.exe`（SEA 单文件）
或 `devplatform-windows.zip` 的 `INSTALL.bat`。同时给出对应架构的官方 Node zip 地址，
供"在 Windows 本机装 Node 后源码直跑"的场景使用。

### 为什么 Termux 是 `pkg`

Node 官方**不发 Android 二进制**（Termux 是 bionic libc，非 glibc），
`linux-arm64.tar.xz` 在 Termux 上跑不起来。Termux 自带 `pkg`，用
`pkg install -y nodejs` 是唯一可靠路径。另外 Termux 下 `/data` 不可写，
部署目录自动改到 `$HOME/devplatform`。

### 为什么默认锁 v22.22.3

Node 自 23 起移除 `win-x86`、自 24 起移除 `linux-armv7l`，且官方从不提供
`linux-arm64-musl`。v22.22.3 是当前**全平台二进制齐全**的 LTS 版本，覆盖上表所有
`auto` / `manual` 项。已核实 `nodejs.org/dist/v22.22.3/` 与 `/dist/latest-v22.x/` 的产物清单。

---

## 3. 环境变量

| 变量 | 默认 | 用途 |
|---|---|---|
| `DP_NODE_VERSION` | `v22.22.3` | 换 Node 版本（须 `vX.Y.Z` 格式，非法值回落默认） |
| `DP_NODE_MIRROR` | `https://nodejs.org/dist` | 换下载源，内网/国内可用 `https://npmmirror.com/mirrors/node` |
| `DP_BOOTSTRAP_NODE` | `1` | 设为 `0` 关闭自动引导，回到方案 A 的「请手工装 Node/Docker」报错 |

示例（内网镜像源）：

```bash
MSYS_NO_PATHCONV=1 DEPLOY_DIR=/data/platform \
DP_NODE_MIRROR=https://npmmirror.com/mirrors/node \
node scripts/remote.js deploy <HOST>
```

---

## 4. 安全与幂等

- **幂等**：引导脚本先检查 `${target}/runtime/bin/node` 且版本 ≥20，合格直接 `NODE_READY` 复用；
  下载的压缩包缓存在 `/tmp`，重复部署不重复下载。
- **凭据**：引导脚本只含版本 / URL / 目标目录，不含任何凭据；凭据仍只从
  `data/state.json` 与远端 `.env` 读取，部署包照旧排除 `.env`、`state.json`、`.env.bak.*`。
- **PATH 隔离**：自动引导的 Node 不在系统 PATH，`startOnHost` 给 `npm install` / `nohup` 加
  `PATH` 前缀，systemd unit 注入 `Environment="PATH=<runtime>/bin:..."`；不污染系统全局 PATH。
- **下载失败不静默**：`curl` / 解压 / 版本校验任一失败都输出 `NODE_*_FAIL` 并中止部署。

---

## 5. 验证

```bash
# 纯函数冒烟（62 项，零网络零 SSH）
node scripts/smoke-node-runtime.js

# 语法检查（含两个新脚本）
npm run check --prefix platform

# 类型检查（基线 78，仅覆盖 platform/src，本改动不触碰）
npm run typecheck --prefix platform

# 前端自检（含 remote.js 的 4 处静态护栏断言）
node scripts/check-frontend.js
```

> **未做真机实测**：TQC-A01 尚未接入，方案 B 的远程引导（`sftpPut` 脚本 + 远端 `sh`）
> 需要一台可 SSH 的无 Node 无 Docker 机器验证。纯函数侧已由 62 项冒烟覆盖；
> 接入机器后建议完整跑一遍 `remote.js deploy` + `verify.js`。

---

## 6. 与方案 A 的关系

| | 方案 A | 方案 B |
|---|---|---|
| 改代码 | 否 | 是（仅 `scripts/`，不动平台核心） |
| 命令数 | 2（装 Node + deploy） | 1（deploy） |
| 平台覆盖 | 仅 aarch64 Linux 手工步骤 | win/linux/mac/安卓 分级处理 |
| 风险 | 最低 | 低（兜底分支新增，其余路径不变） |
| 适用 | 先验证可用性 | 多机型批量部署 / 换机免排查 |

两方案可并存：`DP_BOOTSTRAP_NODE=0` 即退回方案 A 的行为。
