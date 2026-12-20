'use strict';

/**
 * 方案 B · 跨平台 Node 运行时引导 冒烟测试（纯函数，零网络 / 零 SSH）。
 * 覆盖：OS/arch 归一化、平台判定、win/linux/mac/安卓 策略、产物 URL、
 *       脚本幂等与解压标志、开关降级、无官方包 / 未知平台的兜底。
 */
const m = require('./node-runtime.js');

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  console.log(`${ok ? '✔' : '✘'} ${name}: ${actual}${ok ? '' : ` (期望 ${expected})`}`);
  if (ok) pass++; else fail++;
}
function truthy(name, actual) {
  const ok = Boolean(actual);
  console.log(`${ok ? '✔' : '✘'} ${name}`);
  if (ok) pass++; else fail++;
}

/* ---------------- 1. 归一化 ---------------- */
check('arch x86_64', m.normalizeArch('x86_64'), 'x64');
check('arch amd64', m.normalizeArch('amd64'), 'x64');
check('arch aarch64', m.normalizeArch('aarch64'), 'arm64');
check('arch arm64', m.normalizeArch('ARM64'), 'arm64');
check('arch armv7l', m.normalizeArch('armv7l'), 'armv7l');
check('arch i686', m.normalizeArch('i686'), 'x86');
check('arch ppc64le', m.normalizeArch('ppc64le'), 'ppc64le');
check('arch 未知', m.normalizeArch('mips'), 'unknown');
check('os Linux', m.normalizeOs('Linux'), 'linux');
check('os Darwin', m.normalizeOs('Darwin'), 'darwin');
check('os MINGW', m.normalizeOs('MINGW64_NT-10.0'), 'win32');
check('os Windows_NT', m.normalizeOs('Windows_NT'), 'win32');
check('os FreeBSD', m.normalizeOs('FreeBSD'), 'bsd');

/* ---------------- 2. 平台判定 ---------------- */
check('detect Linux arm64', m.detectPlatform({ unameS: 'Linux', unameM: 'aarch64' }).os, 'linux');
check('detect Termux 覆盖 os', m.detectPlatform({ unameS: 'Linux', unameM: 'aarch64', isTermux: true }).os, 'android');
check('detect Termux 由 PREFIX 推断', m.detectPlatform({ unameS: 'Linux', unameM: 'aarch64', prefix: '/data/data/com.termux/files/usr' }).isTermux, true);
check('detect musl', m.detectPlatform({ unameS: 'Linux', unameM: 'x86_64', isMusl: true }).libc, 'musl');
check('detect systemd', m.detectPlatform({ unameS: 'Linux', unameM: 'x86_64', hasSystemd: true }).hasSystemd, true);

/* ---------------- 3. Linux / macOS 自动下载 ---------------- */
const linuxArm = m.resolveRuntime({ unameS: 'Linux', unameM: 'aarch64', hasSystemd: true });
check('Linux arm64 kind', linuxArm.kind, 'auto');
check('Linux arm64 suffix', linuxArm.suffix, 'linux-arm64');
check('Linux arm64 ext', linuxArm.ext, 'tar.xz');
check('Linux arm64 startMode', linuxArm.startMode, 'systemd');
check('Linux arm64 url', linuxArm.url, 'https://nodejs.org/dist/v22.22.3/node-v22.22.3-linux-arm64.tar.xz');
check('Linux arm64 nodeBin', linuxArm.nodeBin, '/data/platform/runtime/bin/node');
truthy('Linux arm64 脚本含 tar -xJf', linuxArm.script.includes('tar -xJf'));
truthy('Linux arm64 脚本含 NODE_READY', linuxArm.script.includes('NODE_READY'));
truthy('Linux arm64 脚本含解压 --strip-components=1', linuxArm.script.includes('--strip-components=1'));

const linuxArmNoSystemd = m.resolveRuntime({ unameS: 'Linux', unameM: 'aarch64' });
check('Linux arm64 无 systemd → nohup', linuxArmNoSystemd.startMode, 'nohup');
const linuxX64Musl = m.resolveRuntime({ unameS: 'Linux', unameM: 'x86_64', isMusl: true });
check('Linux x64 musl suffix', linuxX64Musl.suffix, 'linux-x64-musl');
check('Linux armv7l suffix', m.resolveRuntime({ unameS: 'Linux', unameM: 'armv7l' }).suffix, 'linux-armv7l');
check('Linux ppc64le suffix', m.resolveRuntime({ unameS: 'Linux', unameM: 'ppc64le' }).suffix, 'linux-ppc64le');
check('Linux s390x suffix', m.resolveRuntime({ unameS: 'Linux', unameM: 's390x' }).suffix, 'linux-s390x');

const macArm = m.resolveRuntime({ unameS: 'Darwin', unameM: 'arm64' });
check('macOS arm64 kind', macArm.kind, 'auto');
check('macOS arm64 suffix', macArm.suffix, 'darwin-arm64');
check('macOS arm64 ext', macArm.ext, 'tar.gz');
check('macOS arm64 startMode', macArm.startMode, 'nohup');
truthy('macOS 脚本用 tar -xzf', macArm.script.includes('tar -xzf'));
check('macOS x64 suffix', m.resolveRuntime({ unameS: 'Darwin', unameM: 'x86_64' }).suffix, 'darwin-x64');

/* ---------------- 4. Android / Termux ---------------- */
const termux = m.resolveRuntime({ unameS: 'Linux', unameM: 'aarch64', isTermux: true, home: '/data/data/com.termux/files/home' });
check('Termux kind', termux.kind, 'pkg');
check('Termux target', termux.target, '/data/data/com.termux/files/home/devplatform');
check('Termux startMode', termux.startMode, 'nohup');
truthy('Termux 脚本用 pkg install -y nodejs', termux.script.includes('pkg install -y nodejs'));
truthy('Termux 脚本无 pkg 时明确报错', termux.script.includes('NO_PKG'));
const termuxNoHome = m.resolveRuntime({ unameS: 'Linux', unameM: 'aarch64', isAndroid: true });
check('Termux 无 home 回退 target', termuxNoHome.target, '/data/platform');

/* ---------------- 5. Windows ---------------- */
const winX64 = m.resolveRuntime({ unameS: 'Windows_NT', unameM: 'x86_64' });
check('Windows x64 kind', winX64.kind, 'manual');
check('Windows x64 suffix', winX64.suffix, 'win-x64');
check('Windows x64 url', winX64.url, 'https://nodejs.org/dist/v22.22.3/node-v22.22.3-win-x64.zip');
truthy('Windows 提示官方分发', winX64.hint.includes('devplatform.exe'));
truthy('Windows 说明不走 SSH', winX64.hint.includes('POSIX shell'));
check('Windows x86 suffix', m.resolveRuntime({ unameS: 'Windows_NT', unameM: 'i686' }).suffix, 'win-x86');
check('Windows arm64 suffix', m.resolveRuntime({ unameS: 'Windows_NT', unameM: 'arm64' }).suffix, 'win-arm64');

/* ---------------- 6. 无官方包 / 未知平台兜底 ---------------- */
const armMusl = m.resolveRuntime({ unameS: 'Linux', unameM: 'aarch64', isMusl: true });
check('linux-arm64-musl unsupported', armMusl.kind, 'unsupported');
truthy('无官方包给出换 glibc 建议', armMusl.hint.includes('glibc'));
check('BSD unsupported', m.resolveRuntime({ unameS: 'FreeBSD', unameM: 'amd64' }).kind, 'unsupported');
check('未知架构 unsupported', m.resolveRuntime({ unameS: 'Linux', unameM: 'mips' }).kind, 'unsupported');

/* ---------------- 7. 版本 / 镜像 / 开关 ---------------- */
const custom = m.resolveRuntime({ unameS: 'Linux', unameM: 'aarch64' }, { version: 'v20.19.0', mirror: 'https://npmmirror.com/mirrors/node/' });
check('自定义版本', custom.version, 'v20.19.0');
truthy('自定义镜像生效', custom.url.startsWith('https://npmmirror.com/mirrors/node/v20.19.0/'));
const badVersion = m.resolveRuntime({ unameS: 'Linux', unameM: 'aarch64' }, { version: 'v22;rm -rf' });
check('非法版本回落默认', badVersion.version, m.DEFAULT_NODE_VERSION);
const disabled = m.resolveRuntime({ unameS: 'Linux', unameM: 'aarch64' }, { enabled: false });
check('开关关闭仍给方案', disabled.kind, 'auto');
check('开关关闭标记 enabled=false', disabled.enabled, false);

/* ---------------- 8. 全平台产物 URL 齐备（无 undefined / 无空格） ---------------- */
const allAuto = Object.keys(m.AUTO_ARTIFACTS);
check('自动产物矩阵条数', allAuto.length, 8);
truthy('所有自动产物 URL 合法', allAuto.every((k) => {
  const [os, libc, arch] = k.split('/');
  const r = m.resolveRuntime({ unameS: os === 'darwin' ? 'Darwin' : 'Linux', unameM: arch, isMusl: libc === 'musl' });
  return r.kind === 'auto' && /^https:\/\/\S+\/node-v\S+\.(tar\.xz|tar\.gz)$/.test(r.url);
}));

console.log(`\n方案 B 跨平台运行时冒烟：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
