// 先在旧版本签发一次，再让两个版本在相同路径、同一账库和原始调用目录上冷启动复核。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFileSync,cpSync,mkdirSync,mkdtempSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {unzipSync} from 'fflate';
import {call,childEnv,makeInputs,payload,readJson,snapshot,withClient,writeJson} from './refactor-baseline-case.mjs';

const here=dirname(fileURLToPath(import.meta.url)), bench=resolve(here,'../..'), root=dirname(bench);
const [mode,ref,existing]=process.argv.slice(2);
assert.ok(mode==='record'&&!existing || mode==='compare'&&existing,'record <旧提交> 或 compare <新提交> <record 生成的目录>');
const git=args=>execFileSync('git',args,{cwd:root,maxBuffer:128*1024*1024});
const commit=git(['rev-parse','--verify','--end-of-options',ref+'^{commit}']).toString().trim();
assert.match(commit,/^[a-f0-9]{40}$/);
const runs=join(bench,'.agent-runs');
mkdirSync(runs,{recursive:true});
const run=existing?resolve(existing):mkdtempSync(join(runs,'period-history-'));
assert.equal(dirname(run),runs);
assert.match(basename(run),/^period-history-[\w-]+$/);
const live=join(run,'live'),repo=join(run,'runtime'),issued=join(run,'issued'),phase=join(run,mode);
mkdirSync(phase);
mkdirSync(repo);
const files=unzipSync(git(['archive','--format=zip',commit,'05-reconstruction','06-workbench/server','06-workbench/package.json','06-workbench/package-lock.json','plugins/finance']));
for(const [name,bytes] of Object.entries(files)){
  if(name.endsWith('/'))continue;
  const path=resolve(repo,name),rel=relative(repo,path);
  assert.ok(rel&&!isAbsolute(rel)&&!rel.startsWith('..'));
  mkdirSync(dirname(path),{recursive:true});
  writeFileSync(path,bytes,{flag:'wx'});
}
assert.deepEqual(readJson(join(repo,'06-workbench/package-lock.json')),readJson(join(bench,'package-lock.json')));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const dbFile=join(live,'data','workbench.db'),receipt=join(live,'inputs','receipts.json');
const vatSource=join(live,'inputs','vat.json');

function vatMaterials(owner){
  const period='2026-06',knownAt='2026-06-30';
  const months=Array.from({length:7},(_,i)=>({period:'2026-'+String(6+i).padStart(2,'0'),basis:i?'forecast':'actual',knownAt,state:'open',otherEffects:'none',inputVatTransferOut:0,prepaidVat:0,outputVat:100}));
  const bills=[{issuer:'合成卖方',invoiceNumber:'TEST-1',receipt:'2026-06-01',issueDate:'2026-06-01',eligibility:'eligible',taxAmount:30}];
  writeJson(vatSource,{owner,knownAt,prior:'2026-05',scope:'monthly_general_domestic',inventoryCoverage:'complete',credit:0,months,bills});
  const ptr=jsonPointer=>({jsonPointer}), fields=names=>Object.fromEntries(names.map(key=>[key,{key}]));
  const tables=[
    {kind:'opening',fields:{period:ptr('/prior'),scope:ptr('/scope'),inventoryCoverage:ptr('/inventoryCoverage'),carryCredit:ptr('/credit'),knownAt:ptr('/knownAt')}},
    {kind:'month',rowsPointer:'/months',fields:fields(Object.keys(months[0]))},
    {kind:'invoice',rowsPointer:'/bills',fields:fields(Object.keys(bills[0]))},
  ];
  const dir=join(live,'audit','agent-materials');
  mkdirSync(dir,{recursive:true});
  const inputPath=join(dir,'vat-manifest.json');
  writeJson(inputPath,{version:'finance-vat-planning-materials/1',sources:[{path:vatSource,sha256:sha(readFileSync(vatSource)),ownerField:'enterpriseKey',owner:ptr('/owner'),tables}]});
  return {period,inputPath};
}

if(mode==='record'){
  mkdirSync(live);mkdirSync(issued);mkdirSync(join(run,'hash-witnesses'));
  const scope=JSON.parse(execFileSync(process.execPath,[join(here,'refactor-baseline-case.mjs'),'--seed',repo],{cwd:live,env:childEnv(live,'seed'),encoding:'utf8'}));
  // 这份新建的合成账套同时覆盖一般纳税人按月抵扣。Step 0 的标准种子保持原样。
  const seedDb=new DatabaseSync(dbFile);
  try{assert.equal(seedDb.prepare('UPDATE account_sets SET taxpayer_type=? WHERE id=?').run('一般纳税人',scope.accountSetId).changes,1);}
  finally{seedDb.close();}
  const inputs=makeInputs(live,scope),vat=vatMaterials(scope.enterpriseKey);
  const ids=await withClient(repo,live,'period-issue',async client=>{
    const issue=async(tool,args)=>payload(await call(client,tool,args));
    const month=await issue('finance_workpaper',{manifestPath:inputs.monthly});
    const year=await issue('finance_annual_workpaper',{manifestPaths:inputs.manifests});
    const args={target:{accountSetId:scope.accountSetId,period:vat.period},through:'2026-12',asOf:'2026-06-30',inputPath:vat.inputPath,baseline:[]};
    const old=await issue('finance_vat_plan',{...args,plan:[]});
    const revised=await issue('finance_vat_plan',{...args,plan:{strategy:'earliest_eligible'},handoff:{previousCallId:old.callRef}});
    assert.equal(revised.handoff.previousCallId,old.callRef);
    const pack=readJson(revised.handoff.dataPath);
    assert.equal(pack.previous.status,'verified_record');
    assert.equal(pack.scenarios.plan.months[0].due,'70.00');
    return {month:month.evidence.callRef,year:year.evidence.callRef,first:old.callRef,revised:revised.callRef};
  });
  assert.equal(new Set(Object.values(ids)).size,4);
  for(const name of ['data','audit'])renameSync(join(live,name),join(issued,name));
  writeJson(join(run,'history.json'),{commit,accountSetId:scope.accountSetId,ids});
}
const history=readJson(join(run,'history.json')),ids=history.ids;
for(const name of ['data','audit'])cpSync(join(issued,name),join(live,name),{recursive:true,errorOnExist:true,force:false});
const before=snapshot(dbFile);
const responses=await withClient(repo,live,'period-read',async client=>{
  const target=period=>({accountSetId:history.accountSetId,period});
  const review=async args=>{const response=await call(client,'finance_period_review',args);payload(response);return response;};
  const monthly={target:target('2026-03'),callIds:[ids.month]},annual={target:target('2026-12'),callIds:[ids.year]};
  const prior={target:target('2026-07'),precedingPlanPeriod:'2026-06'};
  const rows=reply=>reply.result.structuredContent.records;
  const result={monthly:await review(monthly),annual:await review(annual),handoffs:await review({...prior,callIds:[ids.first,ids.revised]}),discover:await review(prior)};
  const [m]=rows(result.monthly),[a]=rows(result.annual),[old,current]=rows(result.handoffs);
  for(const [record,id] of [[m,ids.month],[a,ids.year],[old,ids.first],[current,ids.revised]]){
    assert.equal(record.callId,id);assert.equal(record.artifactIntegrity,'verified');assert.equal(record.flags.stale,false);
    assert.equal(record.sources.state,'unchanged');assert.equal(record.versions.code,'unchanged');
  }
  assert.equal(a.annual.recordedAmounts.profitBeforeTax,-12000);
  assert.ok(m.evidence.needsInputCount>0);
  assert.ok(m.nextSteps.some(s=>s.code==='supplement_evidence_then_recompute'));
  assert.deepEqual(rows(result.discover).map(r=>r.callId).sort(),[ids.first,ids.revised].sort());
  assert.equal(old.planning.decisionBasis.expectedPaymentForPeriod,'100.00');
  assert.equal(current.planning.decisionBasis.expectedPaymentForPeriod,'70.00');
  assert.equal(current.planning.previousCallId,ids.first);
  assert.equal(current.planning.period,prior.precedingPlanPeriod);
  assert.equal(current.planning.decisionBasis.expectedPaymentMonth,'2026-07');
  // 同一张已签底稿的原件字节变化，以及同一份交接的原件缺失。
  const bytes=readFileSync(receipt);
  try{
    appendFileSync(receipt,'\n');
    result.changed=await review(annual);
    const [row]=rows(result.changed);
    assert.equal(row.flags.stale,true);assert.equal(row.sources.state,'changed');
    assert.ok(row.nextSteps.some(s=>s.code==='recompute_after_source_or_version_change'));
  }finally{writeFileSync(receipt,bytes);}
  const held=join(phase,'vat-source-held.json');
  renameSync(vatSource,held);
  try{
    result.missing=await review({...prior,callIds:[ids.revised]});
    const [row]=rows(result.missing);
    assert.equal(row.flags.stale,true);assert.ok(row.sources.missing>0);assert.equal(row.flags.unverified,true);
    assert.ok(row.nextSteps.some(s=>s.code==='recompute_after_source_or_version_change'));
  }finally{renameSync(held,vatSource);}
  return result;
});
assert.deepEqual(snapshot(dbFile),before,'期间复核改变了账库终态');
writeJson(join(phase,'responses.json'),responses);
if(mode==='compare')assert.deepEqual(responses,readJson(join(run,'record','responses.json')),'相同历史调用的完整 MCP 响应发生了变化');
const record=key=>payload(responses[key]).records[0];
const report={baseline:history.commit,examined:commit,ids,comparedResponses:Object.keys(responses),wireSha256:sha(readFileSync(join(phase,'responses.json'))),
  monthlyMissing:record('monthly').evidence.needsInputCount,annualAmounts:record('annual').annual.recordedAmounts,
  changed:record('changed').flags,missing:record('missing').sources.missing,vat:payload(responses.handoffs).records.map(r=>({period:r.planning.period,previousCallId:r.planning.previousCallId,due:r.planning.decisionBasis.expectedPaymentForPeriod,paymentMonth:r.planning.decisionBasis.expectedPaymentMonth})),
  sqliteTables:Object.keys(before.tables).length};
writeJson(join(phase,'report.json'),report);
for(const name of ['data','audit'])renameSync(join(live,name),join(phase,name));
renameSync(repo,join(phase,'runtime'));
console.log(JSON.stringify({run,...report}));
