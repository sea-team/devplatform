'use strict';

/**
 * 跨平台 Node 运行时引导策略（方案 B）
 * ------------------------------------------------------------------
 * `remote.js deploy` 在目标机「无 Node >=20、无 Docker」时，调用本模块按
 * OS / CPU 架构选择 Node 运行时的获取方式，再把结果交回 startOnHost 走源码直跑。
 *
 * 设计要点（与项目既有约束一致）：
 *  - 零第三方依赖、纯函数，便于 smoke 脚本直接单测，不依赖 SSH / 网络；
 *  - 只做「判定 + 生成方案」，不执行任何远程命令（执行仍在 remote.js）；
 *  - 平台覆盖 win32 / linux / darwin / android(Termux) 四大类，各自有明确处理：
 *      linux/darwin 可自动下载官方二进制；android 走 Termux pkg；
 *      win32 因 remote.js 的部署命令基于 POSIX shell，给出官方分发替代路径；
 *  - 幂等：已装且版本合格则跳过；可用 DP_BOOTSTRAP_NODE=0 关闭引导。
 *
 * 环境变量（由 remote.js 传入 opts）：
 *   DP_NODE_VERSION   Node 版本，默认 v22.22.3（LTS，官方全平台二进制齐全）
 *   DP_NODE_MIRROR    下载源前缀，默认 https://nodejs.org/dist
 *   DP_BOOTSTRAP_NODE 设为 0 关闭自动引导
 */

const DEFAULT_NODE_VERSION = 'v22.22.3';
const DEFAULT_MIRROR = 'https://nodejs.org/dist';

/** uname -m → 规范化架构标识。 */
function normalizeArch(raw) {
  const m = String(raw || '').trim().toLowerCase();
  if (/^(x86_64|amd64|x64)$/.test(m)) return 'x64';
  if (/^(aarch64|arm64)$/.test(m)) return 'arm64';
  if (/^(armv7l|armv6l|armhf|arm)$/.test(m)) return 'armv7l';
  if (/^(i386|i486|i586|i686|x86)$/.test(m)) return 'x86';
  if (/^ppc64le$/.test(m)) return 'ppc64le';
  if (/^s390x$/.test(m)) return 's390x';
  return 'unknown';
}

/** uname -s → 规范化 OS 标识。 */
function normalizeOs(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (/^linux$/.test(s)) return 'linux';
  if (/^darwin$/.test(s)) return 'darwin';
  if (/^(cygwin|mingw|msys|windows_nt|windows)/.test(s)) return 'win32';
  if (/^(freebsd|openbsd|netbsd|dragonfly)/.test(s)) return 'bsd';
  return 'unknown';
}

/**
 * 由探测结果判定平台。
 * @param {object} probe
 * @param {string} [probe.unameS]   uname -s
 * @param {string} [probe.unameM]   uname -m
 * @param {boolean}[probe.isTermux]  Termux 标记（$PREFIX 含 com.termux）
 * @param {boolean}[probe.isAndroid] uname -o 为 Android 或存在 /system/bin 等特征
 * @param {boolean}[probe.isMusl]    musl libc（Alpine 等）
 * @param {boolean}[probe.hasSystemd] /proc/1/comm === systemd
 * @param {string} [probe.home]     $HOME（Termux 下用于推导目标目录）
 */
function detectPlatform(probe = {}) {
  let os = normalizeOs(probe.unameS);
  const arch = normalizeArch(probe.unameM);
  const isTermux = Boolean(probe.isTermux || /com\.termux/.test(String(probe.prefix || '')));
  const isAndroid = Boolean(probe.isAndroid || isTermux);
  // Termux / Android 的 uname -s 仍是 Linux，需用特征覆盖。
  if (isAndroid) os = 'android';
  return {
    os,
    arch,
    libc: probe.isMusl ? 'musl' : 'glibc',
    isTermux,
    isAndroid,
    hasSystemd: Boolean(probe.hasSystemd),
    home: String(probe.home || ''),
  };
}

/**
 * Node 官方二进制矩阵（v22.x）。值 = 官方包名后缀 / 压缩格式。
 * 依据 nodejs.org/dist/v22.22.3/ 与 /dist/latest-v22.x/ 的实际产物：
 *   linux  : x64 / arm64 / armv7l / ppc64le / s390x 均为 .tar.xz，另有 linux-x64-musl
 *   darwin : x64 / arm64 均有 .tar.gz 与 .tar.xz（此处用 .tar.gz，解压无需 xz）
 *   win32  : x64 / x86 / arm64 均为 .zip
 * 注意：官方**没有** linux-arm64-musl 包，Node 24 起移除 win-x86 与 linux-armv7l，
 * 故默认锁定 v22.22.3 这一「全平台齐全」的 LTS 版本。
 */
const AUTO_ARTIFACTS = {
  'linux/glibc/x64': { suffix: 'linux-x64', ext: 'tar.xz' },
  'linux/glibc/arm64': { suffix: 'linux-arm64', ext: 'tar.xz' },
  'linux/glibc/armv7l': { suffix: 'linux-armv7l', ext: 'tar.xz' },
  'linux/glibc/ppc64le': { suffix: 'linux-ppc64le', ext: 'tar.xz' },
  'linux/glibc/s390x': { suffix: 'linux-s390x', ext: 'tar.xz' },
  'linux/musl/x64': { suffix: 'linux-x64-musl', ext: 'tar.xz' },
  'darwin/glibc/x64': { suffix: 'darwin-x64', ext: 'tar.gz' },
  'darwin/glibc/arm64': { suffix: 'darwin-arm64', ext: 'tar.gz' },
};

/** Windows 官方 zip 包名后缀（供手工安装 / 官方分发说明使用）。 */
const WIN_ARTIFACTS = { x64: 'win-x64', x86: 'win-x86', arm64: 'win-arm64' };

const OS_LABEL = {
  linux: 'Linux', darwin: 'macOS', win32: 'Windows', android: 'Android/Termux', bsd: 'BSD', unknown: '未知系统',
};
const ARCH_LABEL = {
  x64: 'x86_64', arm64: 'ARM64', armv7l: 'ARMv7', x86: 'x86(32位)', ppc64le: 'ppc64le', s390x: 's390x', unknown: '未知架构',
};

/** 生成远端可执行的「自动下载解压 Node」脚本（幂等）。 */
function bootstrapScript(plan) {
  const { version, mirror, suffix, ext, target } = plan;
  const archive = `node-${version}-${suffix}.${ext}`;
  const url = `${mirror}/${version}/${archive}`;
  const runtime = `${target}/runtime`;
  const tarFlag = ext === 'tar.gz' ? '-xzf' : '-xJf';
  return [
    '#!/bin/sh',
    'set -eu',
    `RUNTIME="${runtime}"`,
    `ARCHIVE="${archive}"`,
    `URL="${url}"`,
    'if [ -x "$RUNTIME/bin/node" ] && "$RUNTIME/bin/node" -v 2>/dev/null | grep -qE \'^v(2[0-9]|[3-9][0-9])\\.\'; then',
    '  echo "NODE_READY (复用已有运行时): $("$RUNTIME/bin/node" -v)"',
    '  exit 0',
    'fi',
    'mkdir -p "$RUNTIME" /tmp',
    'if [ ! -f "/tmp/$ARCHIVE" ]; then',
    '  curl -fsSL --max-time 300 -o "/tmp/$ARCHIVE" "$URL" || { echo "NODE_DOWNLOAD_FAIL: 无法下载 $URL"; exit 1; }',
    'fi',
    `tar ${tarFlag} "/tmp/$ARCHIVE" -C "$RUNTIME" --strip-components=1 || { echo "NODE_EXTRACT_FAIL"; exit 1; }`,
    '"$RUNTIME/bin/node" -v || { echo "NODE_BOOTSTRAP_FAIL: 运行时无法执行"; exit 1; }',
    'echo "NODE_READY: $("$RUNTIME/bin/node" -v)"',
  ].join('\n');
}

/** 生成 Termux（Android）下用包管理器装 Node 的脚本（幂等）。 */
function pkgScript() {
  return [
    '#!/bin/sh',
    'set -eu',
    'if command -v node >/dev/null 2>&1 && node -v 2>/dev/null | grep -qE \'^v(2[0-9]|[3-9][0-9])\\.\'; then',
    '  echo "NODE_READY (复用已有): $(node -v)"',
    '  exit 0',
    'fi',
    'command -v pkg >/dev/null 2>&1 || { echo "NO_PKG: 非 Termux 环境，无法使用 pkg"; exit 1; }',
    'pkg install -y nodejs || { echo "NODE_PKG_FAIL"; exit 1; }',
    'command -v node >/dev/null 2>&1 || { echo "NODE_PKG_FAIL: pkg 安装后仍找不到 node"; exit 1; }',
    'echo "NODE_READY: $(node -v)"',
  ].join('\n');
}

/**
 * 主入口：由平台探测结果生成完整的运行时引导方案。
 * @param {object} probe   detectPlatform 的输入（原始探测值）
 * @param {object} [opts]
 * @param {string}[opts.target]   部署目录（默认 /data/platform）
 * @param {string}[opts.version]  Node 版本
 * @param {string}[opts.mirror]   下载源
 * @param {boolean}[opts.enabled] 是否允许自动引导（DP_BOOTSTRAP_NODE !== '0'）
 * @returns {object} plan
 *   kind       'auto' | 'pkg' | 'manual' | 'unsupported'
 *   enabled    自动引导是否开启
 *   target     最终部署目录（Termux 下改到 $HOME 下）
 *   nodeBin    引导后 node 的绝对路径（pkg 类为空，需现场 command -v）
 *   binDir     node 所在目录（用于 PATH）
 *   script     远端执行脚本（auto/pkg）
 *   startMode  'systemd' | 'nohup' | 'manual'
 *   hint       人可读说明 / 人工指引
 */
function resolveRuntime(probe = {}, opts = {}) {
  const p = detectPlatform(probe);
  const version = /^v\d+\.\d+\.\d+$/.test(String(opts.version || '')) ? opts.version : DEFAULT_NODE_VERSION;
  const mirror = String(opts.mirror || DEFAULT_MIRROR).replace(/\/+$/, '');
  const enabled = opts.enabled !== false;
  const label = `${OS_LABEL[p.os]} / ${ARCH_LABEL[p.arch]}${p.os === 'linux' && p.libc === 'musl' ? ' (musl)' : ''}`;

  const base = {
    os: p.os, arch: p.arch, libc: p.libc, label, version, mirror, enabled,
    target: String(opts.target || '/data/platform').replace(/\/+$/, '') || '/data/platform',
    nodeBin: '', binDir: '', script: '', suffix: '', ext: '', url: '',
    kind: 'unsupported', startMode: 'manual', hint: '',
  };

  // ---- Windows：remote.js 的部署命令基于 POSIX shell，SSH 到 Windows 不适用 ----
  if (p.os === 'win32') {
    const suffix = WIN_ARTIFACTS[p.arch] || '';
    return {
      ...base, kind: 'manual', suffix,
      url: suffix ? `${mirror}/${version}/node-${version}-${suffix}.zip` : '',
      strategyLabel: '官方分发（不走 SSH 自动部署）',
      hint: [
        `目标机为 Windows（${ARCH_LABEL[p.arch]}）：remote.js deploy 的命令基于 POSIX shell（uname/tar/systemctl），无法在 Windows 的 SSH 默认 shell 下直接执行。`,
        `请用平台官方 Windows 分发：devplatform.exe（SEA 单文件）或 devplatform-windows.zip 的 INSTALL.bat（README §18）。`,
        suffix ? `若需源码直跑，可在 Windows 本机安装官方 Node ${version}（node-${version}-${suffix}.zip，地址 ${mirror}/${version}/），再运行 node platform/src/server.js。` : '',
      ].filter(Boolean).join('\n'),
    };
  }

  // ---- BSD / 未知系统：不猜，给通用指引 ----
  if (p.os === 'bsd' || p.os === 'unknown' || p.arch === 'unknown') {
    return {
      ...base, kind: 'unsupported', strategyLabel: '不支持自动引导',
      hint: `未识别的平台（${label}）：请手工安装 Node >= 20 后重新执行 deploy，或安装 Docker 走容器方式。`,
    };
  }

  // ---- Android / Termux：官方无 Android 二进制，走 pkg install nodejs ----
  if (p.os === 'android') {
    const home = p.home && /^\/[A-Za-z0-9_./-]+$/.test(p.home) ? p.home.replace(/\/+$/, '') : '';
    const target = home ? `${home}/devplatform` : base.target;
    return {
      ...base, kind: 'pkg', target,
      script: pkgScript(),
      strategyLabel: 'Termux pkg install nodejs',
      startMode: 'nohup',
      hint: home
        ? `Termux 下 /data 不可写，部署目录自动改为 ${target}。`
        : '未能确定 Termux 家目录，请通过 DEPLOY_DIR 显式指定可写目录。',
    };
  }

  // ---- Linux / macOS：自动下载官方二进制 ----
  const key = `${p.os}/${p.libc}/${p.arch}`;
  const art = AUTO_ARTIFACTS[key];
  if (!art) {
    // 典型：linux/musl/arm64 —— 官方没有 arm64-musl 包。
    return {
      ...base, kind: 'unsupported', strategyLabel: '无官方二进制',
      hint: [
        `平台 ${label} 没有对应的 Node 官方预编译包（例如官方不提供 linux-arm64-musl）。`,
        `可选：① 换用 glibc 版系统（Armbian/Debian）；② 用系统包管理器装 Node >= 20 后重新 deploy；③ 安装 Docker 走容器方式。`,
      ].join('\n'),
    };
  }

  const suffix = art.suffix;
  const ext = art.ext;
  const plan = {
    ...base, kind: 'auto', suffix, ext,
    url: `${mirror}/${version}/node-${version}-${suffix}.${ext}`,
    strategyLabel: `自动下载官方 ${suffix}.${ext}`,
    startMode: p.hasSystemd ? 'systemd' : 'nohup',
    nodeBin: `${base.target}/runtime/bin/node`,
    binDir: `${base.target}/runtime/bin`,
  };
  plan.script = bootstrapScript(plan);
  plan.hint = `将 ${plan.url} 解压到 ${base.target}/runtime，随后以 ${plan.startMode} 方式源码直跑。`;
  return plan;
}

module.exports = {
  DEFAULT_NODE_VERSION, DEFAULT_MIRROR,
  AUTO_ARTIFACTS, WIN_ARTIFACTS, OS_LABEL, ARCH_LABEL,
  normalizeArch, normalizeOs, detectPlatform, bootstrapScript, pkgScript, resolveRuntime,
};
