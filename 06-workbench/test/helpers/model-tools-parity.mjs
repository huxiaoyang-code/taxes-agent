// 以同一个已入账的 Step 0 合成库，从两个版本的实际原生入口和模型入口重放同一请求。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {cpSync,lstatSync,mkdirSync,mkdtempSync,realpathSync,renameSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {childEnv,readJson,snapshot,writeJson} from './refactor-baseline-case.mjs';

const bench=resolve(dirname(fileURLToPath(import.meta.url)),'../..'),runs=join(bench,'.agent-runs');
const [mode,tree,source]=process.argv.slice(2);
assert.ok(mode==='record'||mode==='compare','record <旧工作树> <Step0目录> 或 compare <新工作树> <record目录>');
const repo=realpathSync(resolve(tree)),from=realpathSync(resolve(source));
const sourceRuns=dirname(from);
assert.ok(sourceRuns===runs || (mode==='record' && sourceRuns===join(repo,'06-workbench','.agent-runs')),
  'record 只读当前或指定工作树的基线，compare 只使用当前工作树的记录');
assert.match(basename(from),mode==='record'?/^step0-[\w-]+$/:/^model-parity-[\w-]+$/);
const git=args=>execFileSync('git',args,{cwd:repo,encoding:'utf8'}).trim();
assert.equal(git(['status','--porcelain','--untracked-files=all','--','06-workbench/server']),'','先固定待测生产代码');
const commit=git(['rev-parse','HEAD']);
if(mode==='record'){
  const baseline=readJson(join(from,'result.json'));
  assert.equal(baseline.passed,true);assert.equal(baseline.candidate,commit);
  assert.equal(baseline.rounds.candidate.posted.status,'posted');
}
mkdirSync(runs,{recursive:true});
assert.equal(realpathSync(runs),runs);
const run=mode==='record'?mkdtempSync(join(runs,'model-parity-')):from;
const live=join(run,'live'),phase=join(run,mode);
mkdirSync(phase);
if(mode==='record'){
  const data=join(from,'candidate','data');
  assert.equal(realpathSync(data),data);
  cpSync(data,join(run,'seed'),{recursive:true,filter:path=>{
    assert.ok(!lstatSync(path).isSymbolicLink(),'基线数据应为独立文件');
    return true;
  }});
  mkdirSync(live);mkdirSync(join(run,'hash-witnesses'));
  writeJson(join(run,'fixture.json'),{commit,baseline:from});
}
cpSync(join(run,'seed'),join(live,'data'),{recursive:true,errorOnExist:true,force:false});
const env=childEnv(live,'model-parity');
for(const key of Object.keys(process.env))if(!(key in env))delete process.env[key];
Object.assign(process.env,env);
await import('./refactor-baseline-clock.cjs');
const dbFile=env.FINANCE_DATABASE_PATH,before=snapshot(dbFile);
const service=name=>pathToFileURL(join(repo,'06-workbench/server',name)).href;
const api=await import(service('agent-tools.mjs')),entry=await import(service('finance-model-entry.mjs'));
const accountSetId=1,name='ledger_query',args={accountSetId,period:'2026-03',code:'5601'};
const raw=await api.callAgentTool(name,args);
assert.equal(raw.items.length,1);assert.equal(raw.items[0].debit,1000);

const tickets=new Map();
function verifyRef(model,label){
  assert.equal(model.ok,true);assert.equal(model.rawValuesIncluded,false);
  assert.match(model.localRef,/^finref_[a-f0-9]{48}$/);assert.ok(!tickets.has(model.localRef));
  const binding={ref:model.localRef,accountSetId,operation:model.operation};
  const read=entry.readLocalReference(binding);
  assert.deepEqual(read.value,raw);
  const computed=entry.computeLocalReference({...binding,op:'sum',path:'items.[].debit'});
  assert.equal(computed.value,1000);assert.equal(computed.matched,1);
  tickets.set(model.localRef,label);
  return {model,binding,read,computed};
}
async function rejection(fn,code){
  let error;
  try{await fn();}catch(e){error=e;}
  assert.ok(error);if(code)assert.equal(error.code,code);
  return {name:error.name,message:error.message,...error};
}
const first=verifyRef(await api.callAgentModelTool(name,args),'first');
const second=verifyRef(await entry.callModelTool(name,args),'second');
const errors={};
for(const [key,tool,arguments_] of [['unknown','tool_absent',{}],['invalid',name,{...args,accountSetId:0}]]){
  const model=await api.callAgentModelTool(tool,arguments_);
  assert.equal(model.ok,false);
  errors[key]={raw:await rejection(()=>api.callAgentTool(tool,arguments_)),model};
}
const wrongAccount=await rejection(()=>entry.readLocalReference({...first.binding,accountSetId:2}),'output_policy_ref_cross_account');
const wrongOperation=await rejection(()=>entry.readLocalReference({...first.binding,operation:'account_list'}),'output_policy_ref_binding_mismatch');
const revoked=entry.revokeLocalReference(first.binding);
const afterRevocation=await rejection(()=>entry.readLocalReference(first.binding),'output_policy_ref_unknown');
const stillLive=entry.readLocalReference(second.binding);
assert.deepEqual(stillLive.value,raw);
const cold=execFileSync(process.execPath,['--input-type=module','-e',`
  const entry=await import(process.argv[1]);
  try{entry.readLocalReference(JSON.parse(process.argv[2]));throw Error('重启后旧引用仍能读取');}
  catch(e){if(e.code!=='output_policy_ref_unknown')throw e;console.log(e.code);}`,service('finance-model-entry.mjs'),JSON.stringify(second.binding)],{env,cwd:live,encoding:'utf8'}).trim();
const result={exports:Object.keys(api),tools:api.AGENT_TOOL_NAMES,raw,first,second,errors,wrongAccount,wrongOperation,revoked,afterRevocation,stillLive,cold,stats:entry.financeModelEntryStats()};
const {db}=await import(service('db.mjs'));db.close();
assert.deepEqual(snapshot(dbFile),before);
// 保存完整原值；对照时只替换已实际解引用且绑定核验通过的两个随机票据。
writeJson(join(phase,'original.json'),result);
const comparable=JSON.parse(JSON.stringify(result,(_key,value)=>tickets.get(value)??value));
writeJson(join(phase,'comparable.json'),comparable);
if(mode==='compare')assert.deepEqual(comparable,readJson(join(run,'record','comparable.json')));
const report={commit,run,mode,exports:result.exports.length,tools:result.tools.length,readDebit:first.computed.value,verifiedRefs:tickets.size,
  errors:Object.fromEntries(Object.entries(errors).map(([k,v])=>[k,{raw:v.raw.code,model:v.model.error.code}])),cold,sqliteTables:Object.keys(before.tables).length};
writeJson(join(phase,'report.json'),report);
renameSync(join(live,'data'),join(phase,'data'));
console.log(JSON.stringify(report));
