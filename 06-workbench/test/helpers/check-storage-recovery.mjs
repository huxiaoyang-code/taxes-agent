// 固定上一环来源、原件路径和字节初态；保留每次运行的完整原始结果。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {dirname,join,resolve,relative,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {childEnv,readJson,writeJson,snapshot} from './refactor-baseline-case.mjs';
const bench = fileURLToPath(new URL('../../',import.meta.url)), root=resolve(bench,'..');
const runs=join(bench,'.agent-runs'), helper=fileURLToPath(new URL('./storage-recovery-case.mjs',import.meta.url));
const previous='f95646aa3e962b278b93c25cf3f8f5680b2ce830';
const [mode,location,candidateBaseline] = process.argv.slice(2);
const under = (base,path) => {const part=relative(base,path);assert.ok(part&&!isAbsolute(part)&&!part.startsWith('..'));return path;};
const sha = path=>createHash('sha256').update(fs.readFileSync(path)).digest('hex');
const copy = (a,b)=>fs.cpSync(a,b,{recursive:true,errorOnExist:true,force:false});
const run = mode==='record'?fs.mkdtempSync(join(runs,'storage-proof-')):under(runs,resolve(location));
console.log('第六环专项对账目录 '+run);
const live=join(run,'live'),seed=join(run,'seed'),before=join(run,'before');
const child=(repo,stage,data=join(live,'data'))=>{
  const env=childEnv(live,'ring6-'+stage);
  env.NODE_OPTIONS='--require '+JSON.stringify(fileURLToPath(new URL('./refactor-baseline-clock.cjs',import.meta.url)).replaceAll('\\','/'));
  env.WORKBENCH_DATA_DIR=data; env.FINANCE_DATABASE_PATH=join(data,'workbench.db');
  execFileSync(process.execPath,[helper,repo,live,stage],{cwd:join(repo,'06-workbench'),env,stdio:'inherit'});
};
if(mode==='record'){
  const prior=under(runs,resolve(location)), accepted=readJson(join(prior,'result.json'));
  assert.equal(accepted.candidate,previous);
  assert.equal(accepted.passed,true);
  fs.mkdirSync(live);fs.mkdirSync(join(live,'results'));
  copy(join(prior,'candidate','data'),join(live,'data'));copy(join(prior,'candidate','audit'),join(live,'audit'));copy(join(prior,'live','inputs'),join(live,'inputs'));
  const repo=join(prior,'source-candidate');
  child(repo,'install');
  fs.mkdirSync(seed);
  for(const n of ['data','audit','inputs','results'])copy(join(live,n),join(seed,n));
  writeJson(join(run,'input.json'),{previous,prior,initialSha256:sha(join(seed,'data','workbench.db'))});
} else assert.equal(mode,'compare');
const config=readJson(join(run,'input.json'));
assert.equal(config.previous,previous);
assert.equal(sha(join(seed,'data','workbench.db')),config.initialSha256);
let repo=join(config.prior,'source-candidate'),output=before,candidate=previous;
if(mode==='compare'){
  const accepted=under(runs,resolve(candidateBaseline));
  const report=readJson(join(accepted,'result.json'));
  assert.equal(report.passed,true);
  assert.equal(report.previous,previous);
  candidate=report.candidate;
  assert.match(candidate,/^[a-f0-9]{40}$/);
  repo=join(accepted,'source-candidate');
  output=join(run,'after-'+candidate);
  assert.equal(execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),output.split('after-').at(-1));
  for(const n of ['data','audit','inputs','results'])copy(join(seed,n),join(live,n));
}
for(const stage of ['success','replay','rollback','retry','components','restore'])child(repo,stage);
child(repo,'target-post',join(live,'target'));
fs.mkdirSync(output);
writeJson(join(output,'sqlite.json'),snapshot(join(live,'data','workbench.db')));
for(const n of fs.readdirSync(live))fs.renameSync(join(live,n),join(output,n));
if(mode==='compare'){
  const files=fs.readdirSync(join(before,'results')).sort();
  assert.deepEqual(fs.readdirSync(join(output,'results')).sort(),files);
  for(const n of files)assert.deepEqual(readJson(join(output,'results',n)),readJson(join(before,'results',n)),n);
  assert.deepEqual(readJson(join(output,'sqlite.json')),readJson(join(before,'sqlite.json')),'专项 SQLite 终态');
  writeJson(join(output,'report.json'),{previous,candidate,initialSha256:config.initialSha256,files,sqliteSha256:sha(join(output,'sqlite.json')),scenarioFieldDifferences:0,sqliteDifferences:0,passed:true});
}
console.log('第六环专项对账通过 '+output);
