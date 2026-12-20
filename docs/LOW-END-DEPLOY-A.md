# 低配硬件精简部署手册（方案 A · 零改代码）

> 面向 **泰奇猫 TQC-A01**（全志 H6 / 四核 Cortex-A53 / ARM64 aarch64 / 1GB LPDDR3 / 8GB eMMC / 外挂 SMB 存储）一类小硬件：
> **无 Node、无 Docker**，只跑平台核心，集成服务（Gitea / OpenList / 在线 IDE）不安装、按需后补。
>
> 本方案 **不修改任何仓库代码**，纯命令行 + 平台控制台配置。对应代码事实见 `scripts/remote.js` 与 `docker-compose.yml`。
> 若希望"一条命令自动装 Node"，见方案 B（`docs/LOW-END-DEPLOY-B.md`）。
>
> 版本基线：v0.4.31 / 2026-12-19。

---

## 0. 为什么是这样

| 判断 | 依据 |
|---|---|
| 平台核心不卡 | 核心是纯 JS 单进程，实测内存约 16.78 MiB；Cortex-A53 四核足够 |
| 必须用源码直跑，不能跑 Docker | `remote.js` 分流：目标机有 Node ≥20 → systemd/nohup 源码直跑；否则有 Docker → 单容器；都没有 → 报错。**无 Node 无 Docker 会直接抛错**，所以先补 Node |
| 装 Node 而非 Docker | Node 22 官方有 `linux-arm64` 二进制（aarch64/glibc，Armbian 可用），解压即用约 30MB；Docker 在这类机器上开销大且上游镜像多为 amd64 |
| 集成服务不装 | `remote.js deploy` **只部署平台一个服务**，不会拉起 gitea/code-server/openlist 三件套；启动配置里只把它们的 URL 指向 localhost，服务没起就是"离线"，属预期行为 |
| SMB 只作被管存储 | `data/`、`workspace/` 必须留在本地 eMMC；`state.json` 是全量写 + 原子 rename + chmod 600，放 SMB 上慢且不可靠，还含明文凭据 |

---

## 1. 前置条件（一次性）

| 项 | 要求 |
|---|---|
| 目标机系统 | aarch64 / glibc（Armbian、Arch Linux ARM 等），已联网、已开 sshd |
| 目标机架构确认 | `uname -m` 应为 `aarch64`（不是 `armv7l`）；`cat /etc/os-release` 能看到发行版 |
| 目标机权限 | 能 `sudo`/root 写 `/opt`、`/usr/local/bin`，以及部署目录（默认 `/data/platform`） |
| 目标机工具 | `curl`、`tar`（含 xz 支持）、`chmod`（Armbian 默认齐全） |
| 本机（控制端） | Windows + Git Bash + Node ≥20（当前 v22.23.4 可用） |
| 平台已登记主机 | 目标机需先在本平台「服务器」页添加，`deploy` 的 host 参数与该记录的 `host` 字段**完全一致**（`scripts/remote.js` 的 `loadServer` 按 `s.host` 精确匹配） |
| 端口 | 9000 空闲 |

> 当前 `data/state.json` 只登记了 `10.0.0.246`；TQC-A01 需新登记，把它的 IP 记为 `<HOST>` 供下文使用。

---

## 2. 完整命令（按顺序复制执行）

### 步骤 1 · 登记目标机

在平台控制台「服务器」页新增一条记录（或在 `data/state.json` 的 `servers` 数组追加）：

```json
{
  "name": "TQC-A01",
  "host": "<HOST>",
  "port": 22,
  "username": "<SSH用户>",
  "password": "<SSH口令>"
}
```

> 凭据只存本机 `data/state.json`，不会进部署包（`remote.js` 的 `EXCLUDE_FILES` 明确排除 `state.json`、`.env`、`.env.bak.*`）。

### 步骤 2 · 在目标机安装 Node 22 aarch64（一次性）

```bash
ssh <SSH用户>@<HOST> '
  set -e
  mkdir -p /opt/node
  curl -fsSL https://nodejs.org/dist/v22.22.3/node-v22.22.3-linux-arm64.tar.xz \
    | tar -xJ -C /opt/node --strip-components=1
  ln -sf /opt/node/bin/node /usr/local/bin/node
  ln -sf /opt/node/bin/npm  /usr/local/bin/npm
  echo "node=$(node -v) npm=$(npm -v)"
'
```

要点：
- 版本可换，但须是 **Node ≥20 且带 `linux-arm64.tar.xz`** 的官方构建（`nodejs.org/dist/v22.22.3/` 已确认含该包）。
- 装到 eMMC（`/opt`），不要装到 SMB 挂载点。
- 若下载慢，可用国内镜像替换域名（如 `https://npmmirror.com/mirrors/node/v22.22.3/...`）。
- 无外网时：在能联网的机器下载 `node-v22.22.3-linux-arm64.tar.xz`，`scp` 到目标机后 `tar -xJ -C /opt/node --strip-components=1`。

### 步骤 3 · 探测（可选，建议先跑）

```bash
cd "C:/Users/n/WorkBuddy/2026-11-06-15-27-51/devplatform"
MSYS_NO_PATHCONV=1 node scripts/remote.js probe <HOST>
```

确认输出里 `node v22.x` 存在、`uname -srm` 为 `Linux ... aarch64`。

### 步骤 4 · 部署（一条命令）

```bash
cd "C:/Users/n/WorkBuddy/2026-11-06-15-27-51/devplatform" && \
MSYS_NO_PATHCONV=1 DEPLOY_DIR=/data/platform node scripts/remote.js deploy <HOST>
```

说明：
- `MSYS_NO_PATHCONV=1` 防止 Git Bash 把 `/data/platform` 转义成 Windows 路径；也可用 `DEPLOY_DIR` 传目标目录。
- 部署包排除凭据 / `node_modules` / `data` / `workspace` / `windows/{bin,bootstrap,runtime}`。
- 因目标机有 Node ≥20，自动走 `startOnHost`：**systemd**（init=systemd）或 **nohup**（其它），零 Docker。
- `.env`/`state.json` 留在目标机本地；`BUILD_EXECUTOR` 默认 `local`，不会起构建容器。

### 步骤 5 · 验证

```bash
# 健康状态（期望 version=0.4.31, mode=normal, executor=local）
curl -s http://<HOST>:9000/api/health

# 部署收尾日志应含：健康检查 ok、环境体检 N 正常 / 0 异常
# 服务状态
MSYS_NO_PATHCONV=1 node scripts/remote.js status <HOST>

# 端到端回归（在控制端，需 ADMIN_TOKEN）
export DP_TOKEN="$(cat data/deploy-admin-token-246.txt)"   # 换成目标机的 ADMIN_TOKEN
node scripts/verify.js http://<HOST>:9000
```

> 集成服务（Gitea / OpenList / 在线 IDE）在概览里显示"离线 / 未配置"是**预期行为**，不是部署故障。

---

## 3. OpenList 按需安装 + 人工确认接入（可选）

平台把 OpenList 当作"外部可选服务"，已有完整的连接管理机制，**无需改代码**：

| 能力 | 接口 / 位置 |
|---|---|
| 多连接增删改查 | `/api/openlist/connections`（`GET/POST`）、`/api/openlist/connections/:id`（`PUT/DELETE`） |
| 激活某条连接 | `POST /api/openlist/connections/:id/activate` |
| 单连接设置 / 重置 | `/api/openlist/connection`（`GET/PUT`）、`POST /api/openlist/connection/reset` |
| 状态探测 | `GET /api/openlist/status` |
| 持久化 | `state.json` 的 `openlistConnections` + `openlistActiveId` |
| 控制台 | 「存储连接」页（OpenList 连接） |

推荐流程（**平台安装成功后人工确认**）：

1. 先在**另一台机器或需要时再在本机**装好 OpenList（aarch64 有官方二进制；1GB 内存机器上不建议与平台同机部署）。
2. 控制台「存储连接」页新增连接，填 `http://<OPENLIST_IP>:5244` 与口令，点激活。
3. 或走 API：

```bash
TOKEN="<ADMIN_TOKEN>"
BASE="http://<HOST>:9000"

# 新增连接
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"name":"openlist-external","url":"http://<OPENLIST_IP>:5244","user":"admin","password":"<口令>"}' \
  "$BASE/api/openlist/connections"

# 激活（<ID> 取上一步返回或 GET /api/openlist/connections）
curl -s -X POST -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/openlist/connections/<ID>/activate"

# 确认在线
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/openlist/status"
```

> 参考案例：`10.0.0.246` 曾因 active 连接指向不可达的 `10.0.0.219:5244` 而离线，切到本机 `env-default` 连接后 6 项集成服务全部 online。
>
> **注意**：平台内的「集成服务一键安装」（`serviceSetup.js`）调用 `windows\native-services.ps1`（`powershell.exe`），是 **Windows 专用**，arm64 Linux 上该接口会返回 404「未找到安装脚本」。请勿在此机器上依赖它。

---

## 4. 部署后建议的配置（针对 1GB / 8GB eMMC）

| 项 | 建议 | 说明 |
|---|---|---|
| `data/`、`workspace/` | 留在 eMMC | `state.json` 全量写 + 原子 rename + chmod 600，SMB 上慢且不可靠 |
| SMB | 只作"被管理的存储连接"挂载访问 | 不要把平台数据目录架在 SMB 上 |
| 集成服务 | 不安装 | 1GB 内存同时跑平台 + Gitea/OpenList/code-server 基本会 OOM |
| 容器内构建 / AI 终端 / 在线 IDE | 放弃 | 依赖 Docker 或 x64 硬编码运行时，arm64 上不可用 |
| `BUILD_EXECUTOR` | 保持默认 `local` | 避免起构建容器 |

---

## 5. 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `目标机既没有 Node >= 20，也没有 Docker，无法运行平台` | 步骤 2 未生效 / `node` 不在 PATH | `node -v` 确认；重做软链；重新 deploy |
| `平台中未登记主机 <HOST>` | `state.json` 无该 host | 步骤 1 补登记，host 必须精确一致 |
| `目标目录被本机 shell 转义成了 ...` | Git Bash 路径转换 | 加 `MSYS_NO_PATHCONV=1` 或用 `DEPLOY_DIR` |
| `curl` 下载 Node 失败 | 目标机无外网 / TLS 问题 | 换国内镜像或 scp 离线包；确认网口驱动（H6 百兆网口需 AC200 驱动） |
| 部署收尾体检部分 `error` | 集成服务离线 / 无 Git / 无 Docker | 属低配环境预期，核心 API 不受影响；见 §3、§4 |
| 集成服务显示离线 | 本就没安装 | 预期行为，按需走 §3 |
| 概览提示 Git 不可用 | 源码直跑且目标机无 git | 可 `apt install git`；或走 SSH 宿主机兜底（平台内置） |

---

## 6. 与方案 B 的关系

- **方案 A（本文）**：两条命令（装 Node + deploy），零改代码，最稳。
- **方案 B**：改 `scripts/remote.js` 兜底分支，让「无 Node 无 Docker」时**按 OS/arch 自动下载解压 Node**，部署真正收敛成一条命令；并覆盖 win / linux / mac / 安卓 多平台策略。详见 `docs/LOW-END-DEPLOY-B.md`。

> 本文所有命令均为操作手册，**未在本环境实际执行**（TQC-A01 尚未接入、连不上）。执行前请替换 `<HOST>`、`<SSH用户>`、`<口令>`、`<ADMIN_TOKEN>` 等占位符。
