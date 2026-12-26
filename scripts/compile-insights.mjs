// 固定版本编译后撤销辅助任务额外请求的 OIDC 权限。禁止给任何任务授予写权限。
import {execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const file = new URL('../.github/workflows/ci-insights.lock.yml', import.meta.url);
const gh = (...args) => execFileSync('gh', ['aw', ...args], {cwd, encoding:'utf8'});
assert.match(gh('version').trim(), /\bv1\.4\.8$/, '请先核对编译器升级带来的权限变动');
const prior = readFileSync(file, 'utf8');
try {
  gh('compile', 'ci-insights', '--strict', '--no-check-update');
  const src = readFileSync(file, 'utf8');
  const denied = [];
  const locked = src.replace(/^      id-token: write[^\n]*$/gm, (_, offset) => {
    denied.push([...src.slice(0, offset).matchAll(/^  ([a-z_]+):$/gm)].at(-1)?.[1]);
    return '      id-token: none';
  });
  assert.deepEqual(denied, ['activation','conclusion']);
  assert.doesNotMatch(locked, /^\s*[a-z-]+:\s*write(?:\s|$)|write-all/m);
  writeFileSync(file, locked);
  gh('lint', '.github/workflows/ci-insights.md', fileURLToPath(file));
  execFileSync(process.execPath,['--test','tests/ci-insights.test.mjs'],{cwd,stdio:'inherit'});
} catch (err) {
  writeFileSync(file,prior);
  throw err;
}
