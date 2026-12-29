import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readFileSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';

const lock = readFileSync(new URL('../.github/workflows/ci-insights.lock.yml', import.meta.url), 'utf8');
test('CI 报告仅手动启动，默认不调模型，无写权限', () => {
  const triggers = lock.split('\non:\n')[1].split('\npermissions:')[0];
  assert.deepEqual([...triggers.matchAll(/^  ([\w-]+):/gm)].map(m=>m[1]),['workflow_dispatch']);
  assert.match(triggers, /analyze:\n\s+default: false/);
  const activation = lock.split('\n  activation:\n')[1].split('\n    runs-on:')[0];
  assert.match(activation, /\n    if: (?:\(needs\.pre_activation\.outputs\.activated == 'true'\) && )?\(?inputs\.analyze == true\)?$/);
  assert.match(lock, /^  snapshot:\n    name: snapshot\n    needs: activation\n    if: always\(\) && !cancelled\(\)/m);
  assert.match(lock, /^permissions: \{\}$/m);
  assert.doesNotMatch(lock, /^\s*[a-z-]+:\s*write(?:\s|$)|write-all|\bcreate_issue\b/m);
  assert.equal([...lock.matchAll(/^      id-token: none$/gm)].length,2);
  for(const m of lock.matchAll(/^\s*-?\s*uses: (\S+)/gm)) assert.match(m[1],/@[a-f0-9]{40}$/);
});
test('报告区分失败、取消和未完成，不渲染外部标题', () => {
  const py=lock.split("python3 - <<'PY'\n").at(-1).split('\n          PY\n')[0].replace(/^          /gm,'');
  const dir=mkdtempSync(join(tmpdir(),'ci-insights-'));
  try {
    const summary=join(dir,'summary');
    const run=rows=>{
      writeFileSync(join(dir,'runs.json'), JSON.stringify({workflow_runs:rows}));
      execFileSync('python3',['-c',py],{env:{...process.env,RUNNER_TEMP:dir,GITHUB_STEP_SUMMARY:summary,GITHUB_REPOSITORY:'test/repo'}});
      return readFileSync(join(dir,'ci-report.md'),'utf8');
    };
    const result=run(['failure','cancelled',null,'success'].map((conclusion,id)=>({id,conclusion,head_sha:'abcd123456',display_title:'PRIVATE'})));
    assert.equal(readFileSync(summary,'utf8'),result);
    for(const s of ['failure 1','cancelled 1','未完成 1','success 1']) assert.ok(result.includes(s));
    assert.doesNotMatch(result,/PRIVATE/);
    assert.match(run([]),/暂无运行记录/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
