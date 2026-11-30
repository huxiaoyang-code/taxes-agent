// 对齐 Step 0 明细和日志，从原有套件及其中已报告的失败名称识别新增失败。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {createHash} from 'node:crypto';

const {values} = parseArgs({options:{baseline:{type:'string'},candidate:{type:'string'}}});
assert.ok(values.baseline && values.candidate,'请指定 --baseline 和 --candidate 两份日志目录');
const golden = JSON.parse(readFileSync(new URL('../fixtures/refactor-baseline/historical-tests.json',import.meta.url)));
const commands = golden.commands, before = {}, after = {}, exits = {}, logs = {};
const read = (dir,name) => readFileSync(join(dir,name));
const sha = b => createHash('sha256').update(b).digest('hex');
for (const [name,expected] of Object.entries(golden.logSha256)) {
  const original = read(values.baseline,name), current = read(values.candidate,name);
  assert.equal(sha(original),expected,'旧日志不匹配标准答案 '+name);
  before[name] = original.toString('utf8');
  after[name] = current.toString('utf8');
  const exitText = read(values.candidate,name.replace(/\.log$/,'.exit')).toString().trim();
  assert.match(exitText,/^\d+$/);
  exits[name] = Number(exitText);
  logs[name] = sha(current);
}
function suiteResults(text) {
  const body = text.split('=== 汇总 ===');
  assert.equal(body.length,2,'缺少全量测试汇总');
  const results = new Map([...body[1].matchAll(/^[✓✗] (.+) — exit=(\d+)\r?$/gm)].map(m=>[m[1],Number(m[2])]));
  let suite, repeats = false;
  const failed = new Map(), earlyErrors = new Map();
  for (const line of body[0].split(/\r?\n/)) {
    const head = /^=== (.+) ===$/.exec(line);
    if (head && results.has(head[1])) {suite=head[1];repeats=false;continue;}
    if (!suite || repeats) continue;
    if (line==='✖ failing tests:') {repeats=true;continue;}
    const match = /^\s*(?:✗|✖|✘|FAIL|not ok)\s+(.+)$/.exec(line);
    if (match) {
      const id = suite+' / '+match[1].replace(/ \([\d.]+ms\)$/,'');
      failed.set(id,(failed.get(id)??0)+1);
    }
    if (/^(?:Error|TypeError|RangeError|AssertionError)(?: \[[A-Z_]+\])?: /.test(line) && !earlyErrors.has(suite)) earlyErrors.set(suite,line);
  }
  return {results,failed,earlyErrors};
}
const rejected = report => [...report.results].filter(([,exit])=>exit!==0).map(([name])=>name);
const old = suiteResults(before['npm-test.log']), candidate = suiteResults(after['npm-test.log']);
const expected = commands['npm test'];
assert.equal(old.results.size,expected.suites);
assert.deepEqual(rejected(old),expected.failedSuites);
const additions = (items,approved) => items.filter(item=>!approved.includes(item));
const failedSuites = rejected(candidate);
const newCases = [...candidate.failed].filter(([id,count])=>count>(old.failed.get(id)??0)).map(([id])=>id);
const earlyChanges = [];
for (const suite of failedSuites) {
  const named = [...candidate.failed.keys()].some(key=>key.startsWith(suite+' / '));
  if (!named && candidate.earlyErrors.get(suite)!==old.earlyErrors.get(suite)) earlyChanges.push(suite);
}
const full = {suites:candidate.results.size,passed:candidate.results.size-failedSuites.length,failedSuites,
  newFailedSuites:additions(failedSuites,expected.failedSuites),missingSuites:additions([...old.results.keys()],[...candidate.results.keys()]),
  newFailedCases:newCases,changedEarlyErrors:earlyChanges,observedFailedCases:[...candidate.failed.values()].reduce((a,b)=>a+b,0)};
const smokeText = after['smoke.log'], smokeExpected = commands['npm run test:smoke'];
const counts = /^(\d+)\/(\d+) 通过\r?$/m.exec(smokeText);
assert.ok(counts,'smoke 缺少最终用例数');
const smokeCases = [...smokeText.matchAll(/^\s*✗ ([^\r\n]+)\r?$/gm)].map(m=>m[1]);
const smoke = {passed:Number(counts[1]),total:Number(counts[2]),failedCases:smokeCases,newFailures:additions(smokeCases,smokeExpected.failedCases)};
const claudeResult = text => JSON.parse(text.split(/\r?\n/).find(s=>s.startsWith('{"status"')));
const discovery = claudeResult(after['claude-direct.log']), oldDiscovery = claudeResult(before['claude-direct.log']);
const claude = {status:discovery.status,direct:discovery.directCount,native:discovery.nativeCount,marketplace:discovery.marketplace.toolCount,
  namesIdentical:JSON.stringify(discovery.names)===JSON.stringify(oldDiscovery.names),modelInvoked:discovery.modelInvoked};
const officeText = after['office-export.log'], officeExpected = commands['npm run test:office-export'];
const office = {exit:exits['office-export.log'],errors:[...new Set([...officeText.matchAll(/^\s*code: '([^']+)'/gm)].map(m=>m[1]))].sort(),
  duringVoucherPreparation:/at createVoucherBody \(/.test(officeText)};
const passed = !full.newFailedSuites.length && !full.missingSuites.length && !full.newFailedCases.length && !earlyChanges.length &&
  exits['npm-test.log']===(failedSuites.length?1:0) && smoke.total===smokeExpected.total && smoke.total-smoke.passed===smoke.failedCases.length &&
  !smoke.newFailures.length && exits['smoke.log']===(smoke.failedCases.length?1:0) &&
  exits['claude-direct.log']===0 && claude.status==='passed' && claude.namesIdentical && !claude.modelInvoked &&
  [claude.direct,claude.native,claude.marketplace].every(count=>count===commands['npm run check:claude-direct'].direct) &&
  (office.exit===0 || office.exit===officeExpected.exit && office.duringVoucherPreparation && JSON.stringify(office.errors)===JSON.stringify(officeExpected.errors));
console.log(JSON.stringify({baseline:golden.baselineCommit,passed,exits,logs,full,smoke,claude,office},null,2));
process.exitCode = passed ? 0 : 1;
