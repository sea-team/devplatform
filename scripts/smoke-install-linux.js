'use strict';

/**
 * Linux 一键安装入口 冒烟测试（零网络 / 零 SSH / 不改系统）。
 * 守卫目标：
 *   1) install-linux.sh 与方案 B 的 AUTO_ARTIFACTS 矩阵保持单一数据源；
 *   2) shell 语法合法（sh -n）；
 *   3) 每个 Linux 平台分支正确展开，默认版本/镜像/环境变量/降级语义一致；
 *   4) 关键安全与幂等要素不丢失。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const rt = require('./node-runtime.js');
const gen = require('./gen-install-linux.js');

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

const SH = path.join(__dirname, 'install-linux.sh');
const TPL = path.join(__dirname, 'install-linux.sh.tpl');
truthy('install-linux.sh 存在', fs.existsSync(SH));
truthy('install-linux.sh.tpl 模板存在', fs.existsSync(TPL));
const src = fs.readFileSync(SH, 'utf8');
const expected = gen.generate();

/* ---------------- 1. 单一数据源 ---------------- */
check('与生成器输出完全一致', src.replace(/\r\n/g, '\n'), expected);
check('模板占位符已全部替换', /@@[A-Z_]+@@/.test(src), false);
check('无 BOM', src.charCodeAt(0) === 35, true);
// Windows checkout 会按 core.autocrlf 把 .sh 转成 CRLF；只要求内容本身是 LF 语义，
// 不因 checkout 的换行转换误报（与生成器输出已按 CRLF→LF 归一化后比对）。
check('无孤立 CR（LF 语义）', src.replace(/\r\n/g, '\n').includes('\r'), false);

/* ---------------- 2. shell 语法（Windows 上 sh 可能不在 PATH，bash 兜底） ---------------- */
const shOpts = { encoding: 'utf8', cwd: __dirname };
let syntax = spawnSync('sh', ['-n', 'install-linux.sh'], shOpts);
if (syntax.error) syntax = spawnSync('bash', ['-n', 'install-linux.sh'], shOpts);
if (syntax.error) {
  console.log('⚠ 未找到 sh/bash，跳过 shell 语法检查（CI 请用 shell: bash）');
} else {
  check('sh -n 语法检查', syntax.status, 0);
  truthy('sh -n 无错误输出', !syntax.stderr || syntax.stderr.trim() === '');
}

/* ---------------- 3. 平台矩阵（由方案 B 导出） ---------------- */
const linuxKeys = Object.keys(rt.AUTO_ARTIFACTS).filter((k) => k.startsWith('linux/')).sort();
const cases = gen.artifactCases();
check('矩阵分支条数', cases.split('\n').length, linuxKeys.length);
for (const key of linuxKeys) {
  const { suffix, ext } = rt.AUTO_ARTIFACTS[key];
  const line = cases.split('\n').find((l) => l.trim().startsWith(key) && /[) ]/.test(l.trim().slice(key.length, key.length + 1)));
  truthy(`分支存在 ${key}`, line);
  truthy(`分支包名正确 ${key}`, line && line.includes(`SUFFIX=${suffix}; EXT=${ext}`));
  truthy(`脚本含分支 ${key}`, src.includes(`SUFFIX=${suffix}; EXT=${ext}`));
}

/* ---------------- 4. 与方案 B 的策略常量一致 ---------------- */
truthy('默认 Node 版本取方案 B', src.includes(`DP_NODE_VERSION:-${rt.DEFAULT_NODE_VERSION}`));
truthy('默认下载源取方案 B', src.includes(`DP_NODE_MIRROR:-${rt.DEFAULT_MIRROR}`));
truthy('DP_BOOTSTRAP_NODE 开关', src.includes('DP_BOOTSTRAP_NODE'));
truthy('开关关闭时退回方案 A 提示', src.includes('方案 A 行为'));
truthy('架构归一化与方案 B 同口径', src.includes('aarch64|arm64) ARCH=arm64'));
truthy('musl libc 判定', src.includes('LIBC=musl'));
truthy('Termux 明确引导到 pkg 分支', src.includes('pkg 策略'));
truthy('macOS 明确引导到方案 B', src.includes('macOS 请用方案 B'));
truthy('Windows 明确引导到官方分发', src.includes('devplatform.exe / INSTALL.bat'));
truthy('无官方包时给出三条可选路径', src.includes('换 glibc 系统'));

/* ---------------- 5. 引导脚本语义（幂等 / 失败显式） ---------------- */
truthy('复用系统 Node >= 20', src.includes("grep -qE '^v(2[0-9]|[3-9][0-9])\\.'"));
truthy('复用已引导运行时', src.includes('复用已引导的运行时'));
truthy('/tmp 下载缓存', src.includes('/tmp/$ARCHIVE'));
truthy('tar 解压按格式选标志', src.includes('TARFLAG=-xJf'));
truthy('NODE_DOWNLOAD_FAIL 显式报错', src.includes('NODE_DOWNLOAD_FAIL'));
truthy('NODE_EXTRACT_FAIL 显式报错', src.includes('NODE_EXTRACT_FAIL'));
truthy('NODE_BOOTSTRAP_FAIL 显式报错', src.includes('NODE_BOOTSTRAP_FAIL'));
truthy('NODE_READY 标记', src.includes('NODE_READY'));

/* ---------------- 6. 组件包与启动 ---------------- */
truthy('默认下载 Release 组件包', src.includes('devplatform-dist.zip'));
truthy('支持 DP_DIST_FILE 离线投喂', src.includes('DP_DIST_FILE'));
truthy('支持 DP_DIST_URL 换源', src.includes('DP_DIST_URL'));
truthy('反斜杠路径兼容说明', src.includes('反斜杠'));
truthy('python3 解压兜底', src.includes('zipfile'));
truthy('bundle.cjs 完整性校验', src.includes('组件包缺少 bundle.cjs'));
truthy('public/index.html 完整性校验', src.includes('组件包缺少 public/index.html'));
truthy('release.json 完整性校验', src.includes('组件包缺少 release.json'));
truthy('systemd 优先', src.includes('devplatform.service'));
truthy('systemd 注入 PATH', src.includes('Environment="PATH='));
truthy('nohup 降级', src.includes('start_nohup'));
truthy('健康检查', src.includes('/api/health'));
truthy('DP_NO_START 仅安装', src.includes('跳过启动（仅安装）'));
truthy('初始管理员密码提示', src.includes('initial-admin.txt'));

/* ---------------- 7. 安全边界 ---------------- */
check('不拉起集成服务容器', /docker compose up/.test(src), false);
check('不含 install.ps1 / PowerShell', /powershell/.test(src), false);
truthy('数据目录权限收紧', src.includes('chmod 700'));
truthy('.env 权限收紧', src.includes('chmod 600'));
truthy('不覆盖已有 .env', src.includes('[ -f "$TARGET/.env" ] || : > "$TARGET/.env"'));
truthy('声明不装集成服务', src.includes('不装 Docker、不装 Gitea/OpenList/code-server'));

console.log(`\n通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
