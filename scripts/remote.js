'use strict';

/**
 * 平台自身的远程部署 / 运维 CLI（零第三方依赖）。
 *
 *   node scripts/remote.js probe  <host>                     探测目标机环境
 *   node scripts/remote.js deploy <host> [目标目录]          打包上传并启动平台
 *   node scripts/remote.js status <host>                    采集服务器状态
 *   node scripts/remote.js exec   <host> "<命令>"            执行任意远程命令（需谨慎）
 *   node scripts/remote.js script <host> <本地脚本>          上传并执行 Bash 脚本（自动转 LF）
 *   node scripts/remote.js stop   <host>                    停止远端平台服务
 *
 * 凭据只从平台本地 data/state.json 读取，不出现在命令行、日志或打包文件中。
 * 部署时会自动选择运行时：宿主机 Node >= 20 → systemd/nohup；否则 → Docker 容器
 * （优先复用目标机已有的 node 镜像，避免依赖 Docker Hub 可达性）；两者都没有时
 * 走方案 B 跨平台运行时引导（scripts/node-runtime.js）：按 OS/arch 自动装 Node。
 *
 * 方案 B 相关环境变量：
 *   DP_NODE_VERSION   Node 版本（默认 v22.22.3）
 *   DP_NODE_MIRROR    下载源前缀（默认 https://nodejs.org/dist）
 *   DP_BOOTSTRAP_NODE 设为 0 关闭自动引导（回到「需手工装 Node/Docker」的报错）
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const STATE_FILE = process.env.STATE_FILE || path.join(ROOT, 'data', 'state.json');
const { sshExec, sftpPut, collectStatus } = require(path.join(ROOT, 'platform', 'src', 'integrations.js'));

const SERVICE_NAME = 'devplatform';
// 基础镜像不含 git 时，把安装结果固化成本地运行时镜像，避免每次重启都联网装包。
const GIT_RUNTIME_IMAGE = 'devplatform-runtime:git';

function loadServer(host) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch { throw new Error(`无法读取平台状态文件：${STATE_FILE}`); }
  const server = (raw.servers || []).find((s) => s.host === host);
  if (!server) throw new Error(`平台中未登记主机 ${host}，请先在「服务器」页添加`);
  return server;
}

async function run(server, command, timeout = 60000, label = '') {
  if (label) console.log(`\n▶ ${label}`);
  const result = await sshExec(server, command, timeout);
  if (result.stdout) console.log(result.stdout.trim());
  if (result.stderr) console.log(`[stderr] ${result.stderr.trim()}`);
  return result;
}

async function runStrict(server, command, timeout = 60000, label = '') {
  const result = await run(server, command, timeout, label);
  if (result.code !== 0) throw new Error(`${label || '远程命令'}失败（exit=${result.code}）：${result.stderr || result.stdout}`);
  return result;
}

/**
 * Git Bash / MSYS 会把以 / 开头的参数自动转换成本地 Windows 路径
 * （例如 /data/platform → J:/Program Files/.../data/platform）。
 * 这里做识别与还原，并推荐用 DEPLOY_DIR 环境变量传入目标目录。
 */
function normalizeTarget(raw) {
  const value = process.env.DEPLOY_DIR || raw || '/data/platform';
  if (/^[A-Za-z]:[\\/]/.test(value) || /\s/.test(value)) {
    throw new Error(`目标目录被本机 shell 转义成了 "${value}"。请在 Git Bash 下使用 MSYS_NO_PATHCONV=1，或改用 DEPLOY_DIR=/data/platform 传入。`);
  }
  if (!/^\/[A-Za-z0-9_./-]+$/.test(value)) {
    throw new Error(`目标目录格式不合法：${value}（需为绝对路径，且只含字母、数字、_ . / -）`);
  }
  return value.replace(/\/+$/, '') || '/data/platform';
}

/* ------------------------------- 环境探测 -------------------------------- */

const PROBE_COMMAND = [
  'echo "===OS==="; (cat /etc/os-release 2>/dev/null | head -4) || uname -a',
  'echo "===KERNEL==="; uname -srm; echo "init=$(cat /proc/1/comm 2>/dev/null)"',
  'echo "===NODE==="; command -v node || echo "NO_NODE"; node -v 2>/dev/null || true; npm -v 2>/dev/null || true; echo "node_path=$(command -v node)"',
  'echo "===DOCKER==="; docker --version 2>/dev/null || echo "NO_DOCKER"; docker compose version 2>/dev/null || docker-compose version 2>/dev/null || true',
  'echo "===TOOLS==="; for c in git tar curl python3 systemctl; do printf "%s=%s\\n" "$c" "$(command -v $c || echo missing)"; done',
  'echo "===DIR==="; ls -ld /data 2>/dev/null || echo "NO_DATA"; ls -la /data/platform 2>/dev/null | head -25 || echo "NO_PLATFORM_DIR"',
  'echo "===DISK==="; df -h /data / 2>/dev/null | sort -u',
  'echo "===MEM==="; free -m | head -2',
  'echo "===PORTS==="; (ss -lntp 2>/dev/null || netstat -lntp 2>/dev/null) | grep -E ":(9000|3000|8080|5244|5245)[[:space:]]" || echo "9000/3000/8080/5244 均空闲"',
  'echo "===NET==="; curl -s --max-time 8 -o /dev/null -w "npmjs=%{http_code}\\n" https://registry.npmjs.org/ 2>/dev/null || echo "npmjs=unreachable"',
  'echo "===FIREWALL==="; (systemctl is-active firewalld 2>/dev/null || echo "firewalld=inactive"); (command -v ufw >/dev/null && ufw status | head -3 || echo "ufw=none")',
].join('; ');

async function cmdProbe(host) {
  const server = loadServer(host);
  console.log(`目标：${server.username}@${server.host}:${server.port || 22}`);
  await run(server, PROBE_COMMAND, 90000, '探测系统环境');
  try {
    const status = await collectStatus(server);
    console.log('\n▶ 平台状态采集（结构化）');
    console.log(JSON.stringify(status, null, 2));
  } catch (e) {
    console.log(`状态采集失败：${e.message}`);
  }
}

/* --------------------------- tar.gz 打包（零依赖） ------------------------- */

const EXCLUDE_DIRS = new Set(['node_modules', 'data', '.git', 'workspace', 'dist', '.workbuddy']);
const EXCLUDE_FILES = new Set(['.env', 'state.json', 'state.json.tmp']);
// .env.bak.* 含明文凭据（环境配置页每次写入都会生成），任何层级都绝不能进部署包。
// .env / state.json 仅排除仓库根（含真实凭据）；platform/appstore/**/.env 是宝塔模板的
// 公开变量默认值（无凭据），必须随包部署，否则线上 Docker 应用商店 prepare 生成空 .env。
// v0.4.29：修复此前按纯文件名排除，导致 8 个模板 .env 全部丢失的真实缺陷。
const isExcludedFile = (name, relDir) =>
  /^\.env\.bak\./.test(name)
  || (!relDir && EXCLUDE_FILES.has(name));
// Linux 部署包用不到 Windows 随包二进制 / 离线补充包 / 原生服务运行时，
// 这三个目录合计数百 MB，不排除会把每次部署的上传体积放大上千倍。
const EXCLUDE_PATH = /^(?:windows\/(?:bin|bootstrap|runtime)|\.native-probe)(?:\/|$)/;

function collectFiles() {
  const files = [];
  const walk = (absDir, relDir) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (EXCLUDE_DIRS.has(entry.name) || isExcludedFile(entry.name, relDir)) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (EXCLUDE_PATH.test(rel)) continue;
      const abs = path.join(absDir, entry.name);
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) files.push({ name: `devplatform/${rel}`, data: fs.readFileSync(abs) });
    }
  };
  walk(ROOT, '');
  return files;
}

function writeOctal(buf, value, offset, length) {
  buf.write(value.toString(8).padStart(length - 1, '0') + '\0', offset, length, 'ascii');
}

function tarHeader(name, size, mtime) {
  const b = Buffer.alloc(512);
  b.write(name.slice(0, 100), 0, 100, 'utf8');
  writeOctal(b, 0o644, 100, 8);
  writeOctal(b, 0, 108, 8);
  writeOctal(b, 0, 116, 8);
  writeOctal(b, size, 124, 12);
  writeOctal(b, mtime, 136, 12);
  b.fill(0x20, 148, 156);
  b.write('0', 156, 1, 'ascii');
  b.write('ustar\0', 257, 6, 'ascii');
  b.write('00', 263, 2, 'ascii');
  const sum = b.reduce((acc, byte) => acc + byte, 0);
  b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return b;
}

function buildArchive(outFile) {
  const files = collectFiles();
  const chunks = [];
  const mtime = Math.floor(Date.now() / 1000);
  for (const file of files) {
    chunks.push(tarHeader(file.name, file.data.length, mtime));
    chunks.push(file.data);
    const padding = (512 - (file.data.length % 512)) % 512;
    if (padding) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  fs.writeFileSync(outFile, zlib.gzipSync(Buffer.concat(chunks), { level: 9 }));
  return files.length;
}

/* --------------------------- 宿主机 Node 运行方式 -------------------------- */

function unitFile(nodeBin, target, binDir = '') {
  return [
    '[Unit]', 'Description=DevPlatform Unified Console',
    'After=network-online.target', 'Wants=network-online.target', '',
    '[Service]', 'Type=simple', `WorkingDirectory=${target}/platform`,
    // 方案 B：自动引导的 Node 不在系统 PATH，注入其 bin 目录，保证 npm / node 子进程可用。
    ...(binDir ? [`Environment="PATH=${binDir}:/usr/local/bin:/usr/bin:/bin"`] : []),
    'Environment=PORT=9000', `Environment=DATA_DIR=${target}/data`,
    `Environment=WORKSPACE_DIR=${target}/workspace`,
    'Environment=GITEA_URL=http://localhost:3002',
    'Environment=OPENLIST_URL=http://localhost:5244',
    'Environment=CODE_SERVER_URL=http://localhost:8080',
    `ExecStart=${nodeBin} ${target}/platform/src/server.js`,
    'Restart=always', 'RestartSec=5',
    `StandardOutput=append:${target}/data/server.log`,
    `StandardError=append:${target}/data/server.log`, '',
    '[Install]', 'WantedBy=multi-user.target', '',
  ].join('\n');
}

async function startOnHost(server, target, nodeBin, binDir = '') {
  // 方案 B：bootstrap 出来的 Node 不在系统 PATH，给 npm / nohup 显式加 PATH 前缀。
  const pathPrefix = binDir ? `PATH=${binDir}:$PATH ` : '';
  const install = await run(server, `cd ${target}/platform && ${pathPrefix}npm install --omit=dev --no-audit --no-fund 2>&1 | tail -20`, 300000, '安装平台依赖');
  if (install.code !== 0) console.log('⚠ 依赖安装未完全成功，平台仍可零依赖运行（SSH/代理能力关闭）。');

  const init = (await run(server, 'cat /proc/1/comm', 15000)).stdout.trim();
  if (init === 'systemd') {
    const unitLocal = path.join(os.tmpdir(), 'devplatform.service');
    fs.writeFileSync(unitLocal, unitFile(nodeBin, target, binDir), 'utf8');
    await sftpPut(server, unitLocal, `/etc/systemd/system/${SERVICE_NAME}.service`);
    await run(server, `systemctl daemon-reload && systemctl enable ${SERVICE_NAME} >/dev/null 2>&1; systemctl restart ${SERVICE_NAME} && sleep 2 && systemctl is-active ${SERVICE_NAME}`, 90000, '注册并启动 systemd 服务');
  } else {
    await run(server, `pkill -f "${target}/platform/src/server.js" 2>/dev/null || true; cd ${target}/platform && ${pathPrefix}PORT=9000 DATA_DIR=${target}/data WORKSPACE_DIR=${target}/workspace nohup ${nodeBin} src/server.js >> ${target}/data/server.log 2>&1 & sleep 2; echo "PID=$(pgrep -f '${target}/platform/src/server.js' | head -1)"`, 60000, '以 nohup 后台启动');
  }
}

/* ----------------------------- Docker 容器运行方式 ------------------------- */

/** 静默探测：不把镜像探测的原始输出刷进部署日志。 */
async function quiet(server, command, timeout = 90000) {
  return sshExec(server, command, timeout);
}

/** 镜像里的 Node 能否真正启动（老内核上部分 glibc 镜像会 uv_thread_create 断言失败）。 */
async function imageNodeOk(server, image) {
  const r = await quiet(server,
    `timeout 60 docker run --rm ${image} node -e 'process.stdout.write("NODE_OK "+process.version)' 2>/dev/null | tail -1`,
    90000);
  return /NODE_OK/.test(r.stdout || '');
}

/** 镜像里是否自带 git（node:*-bookworm 自带，node:*-alpine / slim 不带）。 */
async function imageHasGit(server, image) {
  const r = await quiet(server,
    `timeout 60 docker run --rm --entrypoint sh ${image} -c 'command -v git >/dev/null 2>&1 && git --version' 2>/dev/null | tail -1`,
    90000);
  return /git version/i.test(r.stdout || '');
}

/**
 * 把 git 固化进本地镜像：优先 apk（Alpine），其次 apt（Debian/Ubuntu）。
 * 软件源不可达时返回原镜像，由平台侧的 SSH 宿主机兜底接管克隆（不会让部署失败）。
 */
async function ensureGitImage(server, baseImage) {
  if (await imageHasGit(server, GIT_RUNTIME_IMAGE)) {
    console.log(`✔ 复用已有运行时镜像：${GIT_RUNTIME_IMAGE}`);
    return GIT_RUNTIME_IMAGE;
  }
  // 内网 / 老机器上的 apk、apt 软件源经常不可达，硬等会让整个部署挂死。
  // 平台侧有 SSH 宿主机兜底，缺 Git 不影响克隆，因此默认跳过联网安装；
  // 确需容器内直接执行 Git 时，用 DP_INSTALL_GIT=1 显式开启。
  if (process.env.DP_INSTALL_GIT !== '1') {
    console.log('ℹ 基础镜像不含 Git：克隆将自动走 SSH 宿主机兜底（依据 HOST_WORKSPACE_DIR 映射）。');
    console.log('  如需容器内直接执行 Git，可设 DP_INSTALL_GIT=1 重新部署以构建带 Git 的本地镜像。');
    return baseImage;
  }
  console.log(`▶ 基础镜像 ${baseImage} 不含 Git，构建带 Git 的运行时镜像 ${GIT_RUNTIME_IMAGE}`);
  const install = [
    // 软件源不可达时要快速失败，不能让部署卡在 apk / apt 上；平台侧会自动走 SSH 兜底。
    'if command -v apk >/dev/null 2>&1; then timeout 75 apk add --no-cache git openssh-client',
    'elif command -v apt-get >/dev/null 2>&1; then timeout 75 apt-get update && timeout 150 apt-get install -y --no-install-recommends git openssh-client',
    'else echo NO_PACKAGE_MANAGER; exit 4; fi',
  ].join('; ');
  const built = await run(server,
    `docker rm -f dp-git-build >/dev/null 2>&1 || true; `
    + `docker run --name dp-git-build --entrypoint sh ${baseImage} -c "${install}" `
    + `&& docker commit dp-git-build ${GIT_RUNTIME_IMAGE} >/dev/null `
    + `&& docker rm -f dp-git-build >/dev/null 2>&1 `
    + `&& docker run --rm --entrypoint sh ${GIT_RUNTIME_IMAGE} -c 'git --version'`,
    240000, '安装 Git 并固化为本地运行时镜像');
  if (built.code === 0 && /git version/i.test(built.stdout)) {
    console.log(`✔ 运行时镜像已就绪：${GIT_RUNTIME_IMAGE}`);
    return GIT_RUNTIME_IMAGE;
  }
  await run(server, 'docker rm -f dp-git-build >/dev/null 2>&1 || true', 20000);
  console.log('⚠ 无法为镜像安装 Git（软件源可能不可达）；平台将启用 SSH 宿主机兜底执行克隆。');
  return baseImage;
}

async function pickNodeImage(server) {
  const result = await run(server, 'docker images --format "{{.Repository}}:{{.Tag}}" | sort', 30000, '查找目标机已有的 Node 镜像');
  // 兼容带仓库前缀的镜像名（例如 docker.m.daocloud.io/library/node:22-bookworm）。
  const images = result.stdout.split('\n').map((s) => s.trim())
    .filter((s) => s && !s.includes('<none>') && /(^|\/)node:/i.test(s))
    .sort((a, b) => (/alpine/i.test(a) ? 1 : 0) - (/alpine/i.test(b) ? 1 : 0));
  const usable = [];
  for (const image of images.slice(0, 8)) {
    // 必须同时满足「Node 能启动」：老内核上 node:*-bookworm 会在 uv_thread_create 断言崩溃，
    // 只看 git 会选出一个根本跑不了平台的镜像。
    if (!(await imageNodeOk(server, image))) {
      console.log(`⚠ 跳过镜像 ${image}：容器内 Node 无法启动（内核 / glibc 不兼容）`);
      continue;
    }
    usable.push(image);
  }
  for (const image of usable) {
    if (await imageHasGit(server, image)) {
      console.log(`✔ 复用自带 Git 的镜像：${image}（Node 与 Git 均可用）`);
      return image;
    }
  }
  if (usable.length) {
    console.log(`✔ 复用可运行镜像：${usable[0]}`);
    return ensureGitImage(server, usable[0]);
  }
  const pull = await run(server, 'docker pull node:20-alpine', 300000, '拉取 node:20-alpine');
  if (pull.code !== 0) throw new Error('目标机无 Node 运行时，且无法拉取 Node 镜像（Docker Hub 不可达）。请先配置镜像加速器或安装 Node >= 20');
  return ensureGitImage(server, 'node:20-alpine');
}

async function startInContainer(server, target, host) {
  const image = await pickNodeImage(server);

  await runStrict(server,
    `docker run --rm --name dp-npm-install -v ${target}/platform:/app -w /app ${image} npm install --omit=dev --no-audit --no-fund`,
    300000, '在容器内安装依赖（写入挂载卷，持久化）');

  const sshReady = await run(server,
    `docker run --rm -v ${target}/platform:/app -w /app ${image} node -e "try{require.resolve('ssh2');console.log('SSH2_OK')}catch(e){console.log('SSH2_MISSING')}"`,
    60000, '校验容器内的 SSH 能力');
  if (!sshReady.stdout.includes('SSH2_OK')) throw new Error('容器内 ssh2 不可用，服务器管理与自动部署功能将无法使用');

  await run(server, `docker rm -f ${SERVICE_NAME} dp-git-build >/dev/null 2>&1 || true`, 30000);

  // 统一的 .env：存放 Token / 密码 / 服务地址，compose 与平台容器共用同一份。
  // 存在时用 --env-file 注入，改凭据后重新 deploy 即可生效，无需改代码。
  const hasEnvFile = (await run(server, `test -f ${target}/.env && echo yes || echo no`, 15000)).stdout.includes('yes');
  const envArgs = hasEnvFile
    ? [`--env-file ${target}/.env`]
    : [
        `-e GITEA_URL=http://${host}:3002`,
        `-e OPENLIST_URL=http://${host}:5244`,
        `-e CODE_SERVER_URL=http://${host}:8080`,
      ];
  console.log(hasEnvFile ? `✔ 使用 ${target}/.env 注入集成服务凭据` : 'ℹ 未发现 .env，使用默认服务地址（集成服务将显示离线）');

  const dockerRun = [
    'docker run -d', `--name ${SERVICE_NAME}`, '--restart unless-stopped',
    '-p 9000:9000',
    `-v ${target}/platform:/app`,
    `-v ${target}/data:/app/data`,
    `-v ${target}/workspace:/workspace`,
    // v0.3.8：把宿主机 .env 以单文件方式挂进容器，控制台「环境配置」页才能读到真实配置文件。
    // --env-file 只在容器启动时注入进程环境；页面写回文件后，标注「需重启」的键要重新 deploy 才生效。
    // 单文件挂载点不能用 tmp + rename 覆盖（会顶掉挂载 inode），平台侧已改为原地写入。
    ...(hasEnvFile ? [
      `-v ${target}/.env:/app/.env:rw`,
      '-e DP_ENV_FILE=/app/.env',
      // .env 备份含明文凭据：放到 /app/data（宿主机 <部署目录>/data，打包时已排除）。
      '-e DP_ENV_BACKUP_DIR=/app/data',
    ] : []),
    // 平台通过 docker.sock 直接调 Docker Engine API 做隔离构建，不需要宿主机 docker CLI。
    '-v /var/run/docker.sock:/var/run/docker.sock',
    '-e PORT=9000 -e DATA_DIR=/app/data -e WORKSPACE_DIR=/workspace',
    // v0.4.8：dsh 终端通过宿主机 Docker daemon 创建一次性容器并 bind mount 会话目录，
    // 需把容器内 /app/data 换算成宿主机真实路径，否则 patch 落在宿主机空目录里不生效。
    `-e HOST_DATA_DIR=${target}/data`,
    // v0.3.4：把「平台跑在这个镜像的容器里」作为环境事实告诉平台，
    // 环境适配中心据此生成指纹、自动推导档案，换机器时无需手工改配置。
    `-e DP_RUNTIME_KIND=container -e DP_RUNTIME_IMAGE=${image}`,
    ...envArgs,
    '-w /app', image, 'node src/server.js',
  ].join(' ');
  await runStrict(server, `${dockerRun} && sleep 2 && docker ps --filter name=${SERVICE_NAME} --format "{{.Names}}|{{.Status}}|{{.Ports}}"`, 120000, '启动平台容器');

  // v0.3.3：Git 是「克隆到工作区」的硬依赖。缺了会在点击时才抛 spawn git ENOENT，
  // 这里在部署阶段就校验并给出明确结论（平台侧另有 SSH 宿主机兜底）。
  const gitCheck = await run(server,
    `docker exec ${SERVICE_NAME} sh -c 'git --version' 2>/dev/null || echo GIT_MISSING`,
    30000, '校验平台容器内的 Git');
  if (/GIT_MISSING/.test(gitCheck.stdout)) {
    console.log('⚠ 平台容器内仍无 Git：克隆将走 SSH 宿主机兜底。请确认 .env 配置了 HOST_WORKSPACE_DIR，且已登记宿主机 SSH。');
  } else {
    console.log(`✔ 平台容器内 ${gitCheck.stdout.trim().split('\n').pop()}，克隆可直接在容器内执行`);
  }
}

/* --------------------------------- 部署 ---------------------------------- */

/**
 * v0.4.0：账号体系默认强制登录，部署收尾的 API 调用要走 ADMIN_TOKEN 机器通道。
 * 用 quiet 读取，令牌绝不进入部署日志；远端 shell 里也只用变量传递，不落到命令行明文。
 */
async function readAdminToken(server, target) {
  const r = await sshExec(server,
    `grep -E '^ADMIN_TOKEN=' ${target}/.env 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\\r\\n'`,
    15000);
  return String(r.stdout || '').trim();
}

/** 远端 curl 用的鉴权头：从远端 .env 现场取值，命令字符串里不出现令牌。 */
const remoteAuthFlag = (target) => `-H "Authorization: Bearer $(grep -E '^ADMIN_TOKEN=' ${target}/.env 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\\r\\n')"`;

async function bootstrapRemote(host, server, token = '', deployDir = '/data/platform') {
  const base = `http://${host}:9000`;
  const auth = token ? { authorization: `Bearer ${token}` } : {};
  const payload = {
    name: server.name, host: server.host, port: server.port || 22,
    username: server.username, password: server.password || '',
    privateKey: server.privateKey || '', privateKeyPath: server.privateKeyPath || '',
    passphrase: server.passphrase || '', deployDir,
  };
  try {
    // 幂等：重复部署时更新同一条记录，避免产生多条相同服务器。
    const existing = await fetch(`${base}/api/servers`, { headers: auth, signal: AbortSignal.timeout(10000) }).then((r) => r.json());
    const same = (existing.data && existing.data.items || []).find((s) => s.host === server.host);
    if (same) payload.id = same.id;

    const created = await fetch(`${base}/api/servers`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(10000),
    }).then((r) => r.json());
    if (!created.ok) throw new Error(created.error);
    const tested = await fetch(`${base}/api/servers/${created.data.id}/test`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...auth },
      body: '{}', signal: AbortSignal.timeout(25000),
    }).then((r) => r.json());
    console.log(`\n▶ 远端平台已登记服务器（${same ? '更新' : '新增'}），容器内 SSH 回连：${tested.ok && tested.data.online ? '成功' : '失败'}`);
  } catch (e) {
    console.log(`\n⚠ 远端服务器登记跳过：${e.message}`);
  }
}

// v0.4.8：AI 终端依赖的 dsh 运行时（node24 + @deepseek-ai/dsh）。
// 平台本体是 node:20 容器、宿主 glibc 2.24，直接跑 node24 glibc 版会失败；
// 用 node24 musl 静态二进制在 node:20-alpine 容器里执行，装到持久卷 /data/dsh-runtime。
const DSH_RUNTIME_DIR = '/data/dsh-runtime';
const DSH_NODE_VERSION = 'v24.22.3';
const DSH_SETUP_SCRIPT = `#!/bin/bash
set -u
RUNTIME=${DSH_RUNTIME_DIR}
NODE_VERSION=${DSH_NODE_VERSION}
if [ -x "$RUNTIME/node/bin/node" ] && [ -e "$RUNTIME/bin/dsh" ]; then
  echo "DSH_RUNTIME_READY"
  exit 0
fi
echo "▶ 准备 dsh 运行时（node $NODE_VERSION + @deepseek-ai/dsh）..."
mkdir -p "$RUNTIME"
cd /tmp
if [ ! -f node24.tar.xz ]; then
  curl -fsSL -o node24.tar.xz "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64-musl.tar.xz" || {
    echo "DSH_SETUP_FAIL: 下载 node24 失败"; exit 1; }
fi
mkdir -p "$RUNTIME/node"
tar -xJf node24.tar.xz -C "$RUNTIME/node" --strip-components=1
# 用 alpine 容器把 dsh 全局装到持久卷（宿主 glibc 太老，不能直接在宿主跑 node24）
docker run --rm -v "$RUNTIME:/opt/dsh" node:20-alpine sh -c '
  export HOME=/opt/dsh/home
  mkdir -p $HOME
  cd /opt/dsh
  npm i -g @deepseek-ai/dsh@latest --prefix /opt/dsh 2>&1 | tail -6
' || { echo "DSH_SETUP_FAIL: 安装 dsh 失败"; exit 1; }
if [ -e "$RUNTIME/bin/dsh" ]; then echo "DSH_RUNTIME_OK"; else echo "DSH_SETUP_FAIL: dsh 未就位"; exit 1; }
`;

async function ensureDshRuntime(server) {
  try {
    const localTmp = path.join(os.tmpdir(), 'dp_dsh_setup.sh');
    const remotePath = '/tmp/dp_dsh_setup.sh';
    fs.writeFileSync(localTmp, DSH_SETUP_SCRIPT.replace(/\r\n/g, '\n'), { encoding: 'utf8', mode: 0o700 });
    await sftpPut(server, localTmp, remotePath);
    const result = await run(server, `chmod +x ${remotePath} && bash ${remotePath}`, 600000, '准备 AI 终端运行时');
    const out = result.stdout || '';
    if (/DSH_SETUP_FAIL/.test(out)) console.log('⚠ AI 终端运行时准备失败（不影响平台主体）：' + out.trim().split('\n').slice(-2).join(' '));
    else if (/DSH_RUNTIME_READY/.test(out)) console.log('✔ AI 终端运行时已就绪（复用现有）');
    else if (/DSH_RUNTIME_OK/.test(out)) console.log('✔ AI 终端运行时已安装（node24 + dsh）');
    else console.log('ℹ AI 终端运行时准备返回：' + out.trim().split('\n').slice(-1)[0]);
  } catch (e) {
    console.log(`⚠ AI 终端运行时准备跳过（不影响平台主体）：${e.message}`);
  }
}

/* --------------------- 跨平台 Node 运行时引导（方案 B） -------------------- */

const nodeRuntime = require(path.join(__dirname, 'node-runtime.js'));

/**
 * 探测目标机平台特征，喂给 node-runtime.js 的纯函数做判定。
 * 全部用 POSIX shell 内建 / 常见命令，失败项留空，由判定层降级处理。
 */
async function detectRemotePlatform(server) {
  const probeCmd = [
    'echo "S=$(uname -s 2>/dev/null || echo unknown)"',
    'echo "M=$(uname -m 2>/dev/null || echo unknown)"',
    'echo "HOME_DIR=$HOME"',
    'echo "PREFIX=${PREFIX:-}"',
    'echo "TERMUX=$([ -n "${PREFIX:-}" ] && echo "$PREFIX" | grep -q com.termux && echo 1 || echo 0)"',
    'echo "ANDROID=$([ "$(uname -o 2>/dev/null)" = "Android" ] && echo 1 || echo 0)"',
    'echo "MUSL=$((ldd --version 2>&1 | grep -qi musl || [ -f /etc/alpine-release ]) && echo 1 || echo 0)"',
    'echo "SYSTEMD=$([ "$(cat /proc/1/comm 2>/dev/null)" = "systemd" ] && echo 1 || echo 0)"',
  ].join('; ');
  const r = await run(server, probeCmd, 30000, '探测目标机平台');
  const kv = {};
  for (const line of String(r.stdout || '').split(/\r?\n/)) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) kv[m[1]] = m[2];
  }
  return {
    unameS: kv.S, unameM: kv.M, home: kv.HOME_DIR, prefix: kv.PREFIX,
    isTermux: kv.TERMUX === '1', isAndroid: kv.ANDROID === '1',
    isMusl: kv.MUSL === '1', hasSystemd: kv.SYSTEMD === '1',
  };
}

/**
 * 无 Node、无 Docker 时按平台引导 Node 运行时，返回 { target, nodeBin, binDir }；
 * 不支持 / 已关闭引导时抛出带人工指引的错误（沿用原有报错语义）。
 */
async function bootstrapNodeRuntime(server, target) {
  const plan = nodeRuntime.resolveRuntime(await detectRemotePlatform(server), {
    target,
    version: process.env.DP_NODE_VERSION,
    mirror: process.env.DP_NODE_MIRROR,
    enabled: process.env.DP_BOOTSTRAP_NODE !== '0',
  });
  console.log(`▶ 平台：${plan.label} · 策略：${plan.strategyLabel}`);
  if (plan.hint) console.log(`  ${plan.hint.replace(/\n/g, '\n  ')}`);
  if (!plan.enabled) {
    throw new Error('已通过 DP_BOOTSTRAP_NODE=0 关闭运行时自动引导；请手工安装 Node >= 20 或 Docker 后重新 deploy');
  }
  if (plan.kind !== 'auto' && plan.kind !== 'pkg') {
    throw new Error(`无法在此平台自动引导 Node 运行时：${plan.hint || plan.label}`);
  }

  const localScript = path.join(os.tmpdir(), 'dp_node_bootstrap.sh');
  const remoteScript = '/tmp/dp_node_bootstrap.sh';
  fs.writeFileSync(localScript, plan.script.replace(/\r\n/g, '\n'), { encoding: 'utf8', mode: 0o700 });
  await sftpPut(server, localScript, remoteScript);
  const r = await run(server, `chmod +x ${remoteScript} && sh ${remoteScript}`, 600000, `引导 Node 运行时 (${plan.strategyLabel})`);
  if (!/NODE_READY/.test(String(r.stdout || ''))) {
    throw new Error(`Node 运行时引导失败：${String(r.stdout || r.stderr || '').trim().split('\n').slice(-3).join(' ')}`);
  }

  // pkg 类（Termux）node 落在 $PREFIX/bin，需现场取绝对路径；auto 类用解压目录。
  const nodeBin = plan.nodeBin || String((await run(server, 'command -v node', 15000)).stdout || '').trim();
  if (!nodeBin) throw new Error('Node 运行时引导后仍找不到 node，请检查目标机 PATH');
  const binDir = plan.binDir || nodeBin.replace(/\/node$/, '');
  return { target: plan.target, nodeBin, binDir };
}

async function cmdDeploy(host, rawTarget = '/data/platform') {
  let target = normalizeTarget(rawTarget);
  const server = loadServer(host);
  console.log(`目标：${server.username}@${server.host} → ${target}`);

  // 1) 本地打包：排除凭据（data/）、依赖与运行时数据
  const archive = path.join(os.tmpdir(), 'devplatform-deploy.tar.gz');
  const count = buildArchive(archive);
  console.log(`▶ 已打包 ${count} 个文件，${(fs.statSync(archive).size / 1024).toFixed(1)} KB（不含凭据/依赖/运行时数据）`);

  // 2) 探测运行时与平台（方案 B 可能在这里调整最终 target，故须早于解压）
  const runtime = await run(server,
    'echo "===NODE==="; (command -v node && node -v) || echo none; echo "===DOCKER==="; (command -v docker && docker --version) || echo none',
    30000, '探测运行时');
  const nodeMajor = Number((runtime.stdout.match(/v(\d+)\.\d+\.\d+/) || [])[1] || 0);
  const hasDocker = /Docker version/.test(runtime.stdout);

  let nodeBin = '';
  let binDir = '';
  let useContainer = false;
  if (nodeMajor >= 20) {
    nodeBin = (await run(server, 'command -v node', 15000)).stdout.trim();
    console.log(`✔ 宿主机 Node ${nodeMajor}，使用 systemd/nohup 方式`);
  } else if (hasDocker) {
    console.log('ℹ 宿主机无 Node >= 20（或 glibc 过旧），使用 Docker 容器方式');
    useContainer = true;
  } else {
    // 方案 B：无 Node、无 Docker → 按 OS/arch 自动引导 Node 运行时，再走源码直跑。
    console.log('ℹ 无 Node >= 20 且无 Docker，启用跨平台运行时引导（方案 B）');
    const boot = await bootstrapNodeRuntime(server, target);
    target = boot.target;
    nodeBin = boot.nodeBin;
    binDir = boot.binDir;
    console.log(`✔ Node 运行时就绪：${nodeBin}，使用 systemd/nohup 方式`);
  }

  // 3) 上传并解压（target 已最终确定）
  const remoteArchive = '/tmp/devplatform-deploy.tar.gz';
  await sftpPut(server, archive, remoteArchive);
  console.log('▶ 压缩包已上传');
  await runStrict(server,
    `mkdir -p ${target}/data ${target}/workspace && tar -xzf ${remoteArchive} -C ${target} --strip-components=1 && echo "FILES=$(find ${target} -type f | wc -l)" && ls ${target}`,
    60000, '解压到目标目录');

  // 部署包刻意排除了 .env / state.json，这里读远端已有的 ADMIN_TOKEN 作为机器通道。
  const adminToken = await readAdminToken(server, target);
  console.log(adminToken
    ? '✔ 已读取远端 ADMIN_TOKEN（机器通道），部署收尾 API 调用将带令牌，不打印令牌值'
    : '⚠ 远端 .env 未配置 ADMIN_TOKEN：强制登录模式下部署收尾的体检 / 服务器登记会被 401 拦截');

  // 4) 启动
  if (useContainer) await startInContainer(server, target, host);
  else await startOnHost(server, target, nodeBin, binDir);

  // 5) 验证 + 收紧状态文件权限
  await run(server, `chmod 600 ${target}/data/state.json 2>/dev/null || true; chmod 600 ${target}/.env 2>/dev/null || true`, 15000);
  const health = await run(server, 'curl -s --max-time 8 http://127.0.0.1:9000/api/health', 30000, '远端健康检查');
  if (!health.stdout.includes('"ok":true')) {
    await run(server, `docker logs --tail 30 ${SERVICE_NAME} 2>&1 | tail -30`, 30000, '容器日志');
    throw new Error('远端健康检查未通过，详见上方容器日志');
  }

  // v0.4.8：AI 终端依赖的 dsh 运行时（Docker 环境才需要；无 Docker 时跳过）。
  if (hasDocker) await ensureDshRuntime(server);

  await bootstrapRemote(host, server, adminToken, target);

  // v0.3.4：部署收尾立刻跑一次深度体检 + 自动处置，把新环境的能力与所选通道
  // 直接打印在部署日志里；这样「换机器部署」不需要登录控制台再排查一遍。
  try {
    console.log('\n▶ 环境体检与自动处置');
    // 用 quiet 避免把整包 JSON 刷进部署日志，下面只打印人可读的摘要。
    const envRaw = await quiet(server,
      `curl -s --max-time 90 ${adminToken ? remoteAuthFlag(target) : ''} -X POST -H 'content-type: application/json' -d '{}' http://127.0.0.1:9000/api/environment/heal`,
      120000);
    const env = JSON.parse((envRaw.stdout || '').trim());
    if (env.ok && env.data) {
      const d = env.data;
      console.log(`\n▶ 环境：${d.info.kind}${d.info.runtimeImage ? ` (${d.info.runtimeImage})` : ''} · 指纹 ${d.fingerprint}${d.environmentChanged ? ' · 检测到环境切换' : ''}`);
      console.log(`▶ 档案：${d.profile.name}${d.profile.derived ? ` → 推导为 ${d.profile.derived}` : ''} · 克隆通道 ${d.applied.gitClone}`);
      console.log(`▶ 体检：${d.summary.ok} 正常 / ${d.summary.warn} 提醒 / ${d.summary.error} 异常`);
      (d.actions || []).forEach((a) => console.log(`   ${a.level === 'warn' ? '⚠' : '✔'} ${a.action}${a.detail ? ` · ${a.detail}` : ''}`));
      (d.checks || []).filter((c) => c.level === 'error').forEach((c) => console.log(`   ✖ ${c.label}：${c.detail} → ${c.advice}`));
    } else {
      console.log('⚠ 环境体检未返回有效结果，可在控制台「环境适配」页手动重检');
    }
  } catch (e) {
    console.log(`⚠ 环境体检调用失败（不影响部署）：${e.message}`);
  }

  await run(server, `docker inspect -f '{{.State.Status}}' ${SERVICE_NAME} 2>/dev/null || systemctl is-active ${SERVICE_NAME} 2>/dev/null || echo unknown`, 30000, '服务状态');
  console.log(`\n✔ 部署完成：http://${host}:9000  （代码与数据位于 ${target}）`);
}

async function cmdScript(host, localScript) {
  if (!localScript) throw new Error('用法：remote.js script <host> <本地脚本路径>');
  const server = loadServer(host);
  const absScript = path.resolve(process.cwd(), localScript);
  // Windows 上编辑的脚本可能是 CRLF，Linux bash 会报 \r 错误，统一转 LF。
  const content = fs.readFileSync(absScript, 'utf8').replace(/\r\n/g, '\n');
  const name = `dp_${path.basename(absScript)}`;
  const localTmp = path.join(os.tmpdir(), name);
  const remotePath = `/tmp/${name}`;
  fs.writeFileSync(localTmp, content, { encoding: 'utf8', mode: 0o700 });
  await sftpPut(server, localTmp, remotePath);
  await run(server, `chmod +x ${remotePath} && bash ${remotePath}`, 600000, `执行远程脚本 ${path.basename(absScript)}`);
}

async function cmdStop(host) {
  const server = loadServer(host);
  await run(server,
    `docker rm -f ${SERVICE_NAME} >/dev/null 2>&1 || true; systemctl stop ${SERVICE_NAME} 2>/dev/null || pkill -f '/data/platform/platform/src/server.js' || true; echo stopped`,
    30000, '停止远端平台');
}

async function main() {
  const [action, host, ...rest] = process.argv.slice(2);
  if (!action || !host) {
    console.log('用法: node scripts/remote.js <probe|deploy|status|exec|stop> <host> [参数]');
    process.exit(1);
  }
  switch (action) {
    case 'probe': return cmdProbe(host);
    case 'deploy': return cmdDeploy(host, rest[0] || '/data/platform');
    case 'status': return console.log(JSON.stringify(await collectStatus(loadServer(host)), null, 2));
    case 'exec': return run(loadServer(host), rest.join(' '), 120000);
    case 'script': return cmdScript(host, rest[0]);
    case 'stop': return cmdStop(host);
    default: throw new Error(`未知操作：${action}`);
  }
}

main().catch((e) => { console.error(`✖ ${e.message}`); process.exitCode = 1; });
