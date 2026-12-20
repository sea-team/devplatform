'use strict';

/**
 * 由方案 B 的平台矩阵生成 Linux 一键安装脚本。
 * ------------------------------------------------------------------
 * 单一数据源：平台 → Node 官方包名/格式的映射来自 scripts/node-runtime.js
 * 的 AUTO_ARTIFACTS（与 remote.js deploy 的运行时引导完全同源），
 * 默认版本与下载源同样取自该模块，避免两处策略漂移。
 *
 * 用法：
 *   node scripts/gen-install-linux.js            # 写入 scripts/install-linux.sh
 *   node scripts/gen-install-linux.js --check    # 只比对，不写文件（供 smoke 调用）
 */
const fs = require('fs');
const path = require('path');
const {
  AUTO_ARTIFACTS, DEFAULT_NODE_VERSION, DEFAULT_MIRROR,
} = require('./node-runtime.js');

const HERE = __dirname;
const TPL = path.join(HERE, 'install-linux.sh.tpl');
const OUT = path.join(HERE, 'install-linux.sh');

/** 把 AUTO_ARTIFACTS 里的 Linux 项展开成 sh 的 case 分支。 */
function artifactCases() {
  const keys = Object.keys(AUTO_ARTIFACTS).filter((k) => k.startsWith('linux/')).sort();
  const width = keys.reduce((n, k) => Math.max(n, k.length), 0);
  return keys.map((k) => {
    const { suffix, ext } = AUTO_ARTIFACTS[k];
    return `  ${k.padEnd(width)}) SUFFIX=${suffix}; EXT=${ext} ;;`;
  }).join('\n');
}

/** 生成完整脚本内容（LF 换行，无 BOM）。 */
function generate() {
  const tpl = fs.readFileSync(TPL, 'utf8').replace(/\r\n/g, '\n');
  const cases = artifactCases();
  if (!cases) throw new Error('AUTO_ARTIFACTS 中没有 Linux 项，无法生成安装脚本');
  const out = tpl
    .replace('@@ARTIFACT_CASES@@', cases)
    .replace('@@NODE_VERSION@@', DEFAULT_NODE_VERSION)
    .replace('@@NODE_MIRROR@@', DEFAULT_MIRROR);
  if (/@@[A-Z_]+@@/.test(out)) throw new Error('模板存在未替换的占位符');
  return out;
}

function main() {
  const content = generate();
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n') : '';
    if (current !== content) {
      console.error('install-linux.sh 与方案 B 矩阵不同步，请运行 node scripts/gen-install-linux.js');
      process.exit(1);
    }
    console.log('install-linux.sh 与方案 B 矩阵一致');
    return;
  }
  fs.writeFileSync(OUT, content, { encoding: 'utf8', mode: 0o755 });
  console.log(`已生成 ${OUT}（${artifactCases().split('\n').length} 个 Linux 平台分支）`);
}

if (require.main === module) main();

module.exports = { generate, artifactCases, OUT };
