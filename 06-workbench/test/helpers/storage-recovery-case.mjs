// 第六环专项只访问显式合成工作区。每个阶段都由独立 Node 进程执行。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {snapshot} from './refactor-baseline-case.mjs';
import {syntheticVoucherEvidence} from './synthetic-posting-evidence.mjs';

const [repoArg, liveArg, scenario] = process.argv.slice(2);
const repo = resolve(repoArg), live = resolve(liveArg);
const load = name => import(pathToFileURL(join(repo,'06-workbench/server',name+'.mjs')));
const file = process.env.FINANCE_DATABASE_PATH;
assert.equal(file,join(process.env.WORKBENCH_DATA_DIR,'workbench.db'));
assert.ok(live.split(/[\\/]/).includes('.agent-runs') && file.startsWith(live));
const results = join(live,'results');
const save = (name,value) => fs.writeFileSync(join(results,name+'.json'),JSON.stringify(value,null,2)+'\n',{flag:'wx'});
const read = name => JSON.parse(fs.readFileSync(join(results,name+'.json'),'utf8'));
const {db} = await load('db');
const A = await load('accounting'), C = await load('local-audit-coordinator');
const {withPostingAttempt} = await load('posting-evidence-guard');
const L = await load('local-write-lock'), S = await load('local-batch-storage');
const LB = await load('local-backup');
const op = (id,fn) => C.withRequestMetadata({operationId:id,actor:'domain'},fn);
const account = 1, period = '2026-03';
const rawVoucher = (amount,number) => ({period,voucher_date:'2026-03-20',number,summary:'第六环合成凭证',status:'posted',entries:[{code:'1002',debit:amount},{code:'5001',credit:amount}]});
const currentLocks = () => db.prepare('SELECT * FROM local_batch_locks ORDER BY resource_key').all();
const receipt = id => db.prepare('SELECT receipt_json FROM audit_operations WHERE operation_id=? AND attempt=1').get(id)?.receipt_json;
const evidence = request => syntheticVoucherEvidence(request,process.env.FINANCE_SOURCE_ROOT);
async function install() {
  const bank = await load('bank-storage'), aux = await load('auxiliary-storage');
  await bank.ensureBankSchema(db,{dbPath:file,dataDir:process.env.WORKBENCH_DATA_DIR,backupService:LB});
  await aux.ensureAuxiliarySchema(db,{dbPath:file,outDir:join(live,'aux-protection')});
  const input = {schemaVersion:1,jobKey:'r6-job',items:[{itemKey:'item',source:{system:'synthetic',enterpriseKey:'SYNTHETIC-STEP0',enterpriseName:'合成企业'},periods:[{period,imports:[{batchId:'r6-batch',mode:'create',payloadFile:'batch-input.json',confirmNewBinding:true}]}]}]};
  fs.writeFileSync(join(live,'inputs','batch-input.json'),'{"amount":42.37}\n',{flag:'wx'});
  const checked = S.validateManifest(input);
  assert.equal(checked.ok,true,JSON.stringify(checked.errors));
  const manifestJson = S.canonicalJson(checked.manifest);
  const plan = S.buildPlan({manifest:checked.manifest,manifestDir:join(live,'inputs')});
  S.createJob(db,{manifest:checked.manifest,manifestJson,manifestHash:S.sha256(manifestJson),outputDir:join(live,'old-output'),...plan});
  save('voucher-request',evidence(rawVoucher(137.29,11)));
  save('retry-voucher-request',evidence(rawVoucher(42.37,12)));
  save('target-voucher-request',evidence(rawVoucher(19.17,13)));
  assert.deepEqual(currentLocks(),[]);
  const mem = await load('business-memory-storage');
  assert.equal(mem.inspectBusinessMemorySchema(db).ok,true);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
}
function success() {
  const v = op('r6-success',()=>A.createVoucher(account,read('voucher-request')));
  assert.equal(v.status,'posted');
  assert.deepEqual(v.entries.map(e=>[e.code,e.debit,e.credit]),[['1002',137.29,0],['5001',0,137.29]]);
  const proof = JSON.parse(receipt('r6-success'));
  assert.equal(proof.state,'succeeded');
  assert.deepEqual(currentLocks(),[]);
  save('success',{voucher:v,rawReceipt:receipt('r6-success'),trialBalance:A.trialBalance(account,period)});
}
function coldReplay() {
  const saved = read('success'), request = read('voucher-request');
  const before = A.listVouchers(account,{period});
  const result = op('r6-success',()=>A.createVoucher(account,request));
  assert.deepEqual(result,saved.voucher);
  assert.deepEqual(A.listVouchers(account,{period}),before);
  assert.deepEqual(A.trialBalance(account,period),saved.trialBalance);
  assert.equal(receipt('r6-success'),saved.rawReceipt);
  const changed = structuredClone(request);
  changed.entries[0].debit = changed.entries[1].credit = 138;
  assert.throws(()=>op('r6-success',()=>A.createVoucher(account,changed)),{code:'audit_operation_conflict'});
  assert.deepEqual(A.listVouchers(account,{period}),before);
  assert.deepEqual(currentLocks(),[]);
  save('replay',{operation:'r6-success',rawReceipt:receipt('r6-success'),total:before.length,conflict:'audit_operation_conflict'});
}
const scope = {kind:'account_set',value:account};
const accountingRows = d => Object.fromEntries(['account_sets','accounts','periods','opening_balances','vouchers','voucher_entries','asset_cards','asset_depreciation_runs','voucher_correction_claims'].map(name=>[name,d.prepare('SELECT * FROM '+name+' ORDER BY rowid').all()]));
const byOperation = id => db.prepare('SELECT operation_id,attempt,state,receipt_json FROM audit_operations WHERE operation_id=? OR parent_operation_id=? ORDER BY operation_id,attempt').all(id,id);
function importedVoucher(attempt,request) {
  return op('r6-retry',()=>withPostingAttempt(db,account,'import.append',request,()=>C.runDomainOperation(db,{action:'import.append',scope,request:{voucher:request},context:{attempt}},()=>A.createVoucher(account,request))));
}
function rollback() {
  const request = read('retry-voucher-request'), before = accountingRows(db);
  const peer = new DatabaseSync(file,{readOnly:true});
  const witnessed = [];
  db.function('r6_witness',(count)=>{witnessed.push(count);assert.deepEqual(accountingRows(peer),before);return 1;});
  try {
    for(const [parent,run] of [
      ['batch.stage',()=>op('r6-rollback',()=>withPostingAttempt(db,account,'batch.stage',request,()=>
        C.runAuditedBatchStage(db,{action:'batch.stage',operationId:'r6-rollback',scope,request:{voucher:request}},
          [{action:'voucher.create_posted',scope,request:[account,request]}],()=>A.createVoucher(account,request))))],
      ['import.append',()=>importedVoucher(1,request)]
    ]) {
      db.exec(`CREATE TEMP TRIGGER r6_abort BEFORE INSERT ON audit_events WHEN NEW.action='${parent}' AND NEW.outcome='succeeded'
        BEGIN SELECT r6_witness((SELECT COUNT(*) FROM voucher_entries e JOIN vouchers v ON v.id=e.voucher_id WHERE v.number=12)); SELECT RAISE(ABORT,'synthetic-before-commit'); END`);
      try {assert.throws(run);} finally {db.exec('DROP TRIGGER r6_abort');}
      assert.deepEqual(accountingRows(peer),before);assert.deepEqual(currentLocks(),[]);
    }
  } finally {peer.close();}
  assert.deepEqual(witnessed,[2,2]);
  const parentAndChild=byOperation('r6-rollback'), retry=byOperation('r6-retry');
  assert.equal(parentAndChild.length,2);assert.equal(retry.length,1);
  for(const row of [...parentAndChild,...retry]){assert.equal(row.state,'failed');assert.equal(JSON.parse(row.receipt_json).state,'failed');}
  save('rollback',{witnessed,accounts:before,parentAndChild,retry});
}
function retry() {
  const previous=read('rollback'), request=read('retry-voucher-request');
  assert.deepEqual(JSON.parse(JSON.stringify(accountingRows(db))),previous.accounts);
  assert.deepEqual(JSON.parse(JSON.stringify(byOperation('r6-rollback'))),previous.parentAndChild);
  assert.deepEqual(JSON.parse(JSON.stringify(byOperation('r6-retry'))),previous.retry);
  assert.deepEqual(currentLocks(),[]);
  const v=importedVoucher(2,request);
  assert.equal(v.status,'posted');assert.equal(v.number,12);
  const one=A.listVouchers(account,{period}).filter(row=>row.number===12);
  assert.equal(one.length,1);assert.deepEqual(one[0].entries.map(e=>[e.code,e.debit,e.credit]),[['1002',42.37,0],['5001',0,42.37]]);
  assert.deepEqual(byOperation('r6-retry').map(r=>[r.attempt,r.state]),[[1,'failed'],[2,'succeeded']]);
  assert.deepEqual(currentLocks(),[]);
  save('retry',{voucher:v,attempts:byOperation('r6-retry')});
}
async function bankAuxMemoryLocks(){
  const B=await load('bank-reconciliation'), X=await load('auxiliary-accounting'), M=await load('business-memory-storage');
  const bank={accountSetId:account,bankAccountId:'SYN-BANK',sourceId:'SYN'};
  op('r6-bank-account',()=>B.registerBankAccount(db,{...bank,glAccountCode:'1002',displayName:'合成银行',currency:'CNY'}));
  const mapping={columns:{date:'date',summary:'summary',amount:'amount',direction:'direction',refId:'ref'},amountMode:'amount_direction',directionLabels:{inflow:['in'],outflow:['out']},currency:'CNY'};
  const csv=n=>'date,summary,amount,direction,ref\n2026-03-03,synthetic,'+n+',in,SYN-REF\n';
  const bankImport=(id,batchId,amount)=>op(id,()=>B.importBankBatch(db,{...bank,period,mapping,batchId,csvText:csv(amount)}));
  bankImport('r6-bank-original','R6-ORIGINAL',200);
  const transactions=()=>db.prepare('SELECT * FROM bank_transactions ORDER BY id').all();
  const original=transactions(),failed=[];
  assert.equal(original.length,1);
  for(let n=1;n<=2;n++){
    const id='r6-bank-failure-'+n;
    assert.throws(()=>bankImport(id,'R6-RETRY',201),e=>e.code==='source_transaction_content_changed'&&e.auditRecorded===true);
    const row=db.prepare("SELECT * FROM bank_batches WHERE batch_id='R6-RETRY'").get();
    assert.equal(row.attempts,n);assert.equal(row.status,'failed');assert.deepEqual(transactions(),original);
    failed.push({row,receipt:JSON.parse(receipt(id))});
  }
  bankImport('r6-bank-corrected','R6-RETRY',200);
  assert.deepEqual(transactions(),original);
  db.exec("CREATE TEMP TRIGGER r6_no_bank_failure BEFORE INSERT ON bank_batches WHEN NEW.status='failed' BEGIN SELECT RAISE(ABORT,'synthetic-bank-writeback'); END");
  try {assert.throws(()=>bankImport('r6-bank-fault','R6-FAULT',202),e=>C.operationErrorEvidence(e)?.applied==='unknown');}
  finally{db.exec('DROP TRIGGER r6_no_bank_failure');}
  assert.throws(()=>bankImport('r6-bank-fault','R6-FAULT',202),{code:'audit_operation_pending'});
  assert.equal(db.prepare("SELECT count(*) n FROM bank_batches WHERE batch_id='R6-FAULT'").get().n,0);
  const entity=op('r6-aux-create',()=>X.createAuxiliaryEntity(db,{accountSetId:account,kind:'party',code:'R6-PARTY',name:'合成往来单位',requestId:'R6-CREATE'}));
  const updated=op('r6-aux-update',()=>X.updateAuxiliaryEntity(db,{accountSetId:account,entityId:entity.id,name:'合成往来单位乙',reason:'synthetic'}));
  const entry=db.prepare("SELECT e.id FROM voucher_entries e JOIN vouchers v ON e.voucher_id=v.id WHERE v.number=11 AND e.code='1002'").get();
  const allocation=op('r6-aux-allocate',()=>X.replaceAuxiliaryAllocations(db,{accountSetId:account,entryId:entry.id,allocations:[{partyId:entity.id,debit:27.29}],requestId:'R6-ALLOCATE',reason:'synthetic'}));
  assert.equal(allocation.allocations[0].debitCents,2729);
  const memoryScope={accountSetId:account,enterpriseKey:'SYNTHETIC-STEP0',period,databaseInstanceId:db.prepare('SELECT instance_id FROM audit_database_instances WHERE is_active=1').get().instance_id};
  const method={topic:'calculation',objectKey:'R6',effectiveFrom:period,authority:'candidate',definition:{title:'合成核算口径'},expectedRevision:0};
  const version=M.appendBusinessMemoryMethodVersion(db,memoryScope,method);
  assert.equal(version.revision,1);assert.throws(()=>M.appendBusinessMemoryMethodVersion(db,memoryScope,method),/finance_memory_revision_conflict/);
  const lock=L.acquireWriteResources(db,['account-set:1'],{instance:'r6-lock'});
  const [token]=L.writeResourceLocks(db,lock);
  const other=new DatabaseSync(file);
  try {
    L.renewWriteResources(db,lock);
    assert.throws(()=>L.acquireWriteResources(other,['account-set:1'],{instance:'r6-peer'}),{code:'lock_active'});
    assert.throws(()=>S.renewLock(db,token,{}),{code:'lock_capability_invalid'});
    assert.throws(()=>L.withWriteResources(other,lock,()=>assert.fail('错误连接进入写入')),{code:'fence_lost'});
    L.withWriteResources(db,lock,()=>L.assertWriteCommitFence(db));
  } finally {other.close();L.releaseWriteResources(db,lock);}
  assert.throws(()=>S.assertFence(db,token),{code:'fence_lost'});
  assert.deepEqual(currentLocks(),[]);
  save('components',{failed,corrected:db.prepare("SELECT * FROM bank_batches WHERE batch_id='R6-RETRY'").get(),fault:byOperation('r6-bank-fault'),original,updated,allocation,version,memoryScope,token});
}
const digestFile = path => createHash('sha256').update(fs.readFileSync(path)).digest('hex');
function checkedHistory(target,ready) {
  const readRows=(d,name)=>d.prepare('SELECT * FROM "'+name+'" ORDER BY rowid').all();
  const exact=[];
  for(const {name} of db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()){
    const original=readRows(db,name),restored=readRows(target,name);
    if(name==='audit_database_instances'||name==='local_batch_database_instances'){
      assert.deepEqual(restored.slice(0,original.length).map(r=>({...r})),original.map(r=>({...r,is_active:0})));
      assert.equal(restored.length,original.length+1);
      assert.equal(restored.at(-1).parent_instance_id,original.find(r=>r.is_active===1).instance_id);
    }else if(name==='local_batch_job_bindings'||name==='local_batch_input_bindings'){
      assert.deepEqual(restored.slice(0,original.length),original);
      assert.equal(restored.length,original.length*2);
    }else if(ready&&(name==='audit_operations'||name==='audit_events')){
      assert.deepEqual(restored.slice(0,original.length),original);
      assert.equal(restored.length,original.length+1);assert.equal(restored.at(-1).action,'restore.activate');
    }else if(ready&&name==='sqlite_sequence'){
      const after=Object.fromEntries(restored.map(r=>[r.name,r.seq]));
      assert.deepEqual(after,Object.fromEntries(original.map(r=>[r.name,r.seq+(r.name==='audit_events'?1:0)])));
    }else{
      assert.deepEqual(restored,original,name);exact.push(name);
    }
  }
  assert.equal(target.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.deepEqual(target.prepare('PRAGMA foreign_key_check').all(),[]);
  return exact;
}
const backupArgs=()=>({backupDir:join(live,'backup'),targetDir:join(live,'target'),ledgerPath:join(live,'ledger','restore.db'),operationId:'r6-restore'});
async function restore() {
  const RB=await load('local-restore-batch'), AS=await load('local-audit-storage'), R=await load('local-restore-control');
  const M=await load('business-memory-storage'), components=read('components');
  assert.deepEqual(M.getBusinessMemoryMethod(db,components.memoryScope,components.version.methodRef),components.version);
  assert.equal(db.prepare("SELECT debit_cents FROM aux_allocations").get().debit_cents,2729);
  assert.deepEqual(currentLocks(),[]);
  const srcBefore=snapshot(file),args=backupArgs();
  fs.mkdirSync(join(live,'ledger'));
  const backup=LB.createBackup({dbPath:file,outDir:args.backupDir});
  assert.equal(backup.ok,true,JSON.stringify(backup));
  const check=LB.verifyBackup({backupDir:args.backupDir});
  assert.equal(check.ok,true,JSON.stringify(check));
  const snapshotPath=join(args.backupDir,LB.SNAPSHOT_FILE),sourceHash=digestFile(snapshotPath);
  assert.equal(sourceHash,check.manifest.snapshot.sha256);
  const fresh=LB.restoreNew(args);
  assert.equal(fresh.ok,true,JSON.stringify(fresh));
  const {receipt}=fresh;
  assert.equal(receipt.target.writeState,'pending');
  assert.equal(receipt.source.snapshot.sha256,sourceHash);
  const targetFile=join(args.targetDir,'workbench.db'),pendingHash=digestFile(targetFile);
  assert.equal(pendingHash,receipt.target.database.sha256);
  const t=new DatabaseSync(targetFile);
  let plan,pendingTables;
  try{
    t.exec('PRAGMA foreign_keys=ON');
    pendingTables=checkedHistory(t,false);
    assert.throws(()=>R.assertRestoreWritable(t),{code:'restore_target_pending'});
    assert.throws(()=>S.acquireLock(t,{resourceKey:'account-set:1',instance:'r6-pending'}),{code:'restore_target_pending'});
    t.exec('BEGIN');
    try {
      for(const fn of [()=>LB.assertPrivateRestoreCapability(t,{}),()=>AS.markAuditInstanceFork(t,{capability:{}}),()=>AS.upgradeRestoreAuditSchema(t,{capability:{}}),()=>AS.recordRestoreActivation(t,{capability:{}})])assert.throws(fn,{code:'restore_contract_required'});
      await assert.rejects(S.upgradeRestoreBatchSchema(t,{capability:{}}),{code:'restore_contract_required'});
      const I=await load('import-storage');
      await assert.rejects(I.upgradeRestoreImportSchema(t,{capability:{}}),{code:'restore_contract_required'});
    }finally{t.exec('ROLLBACK');}
    const jobs=RB.restorePlanRequirements(t);
    assert.equal(jobs.length,1);assert.equal(jobs[0].inputs.length,1);
    plan={version:1,targetInstanceId:receipt.targetInstanceId,jobs:jobs.map(j=>({jobKey:j.jobKey,outputRoot:join(live,'new-output'),inputs:j.inputs.map(i=>({inputKey:i.inputKey,mode:'saved_snapshot',source:null})),reports:j.reports.map(r=>({stageId:r.stageId,action:'review'}))}))};
  }finally{t.close();}
  const outDir=join(live,'activate-protection');
  const wrong=await RB.checkRestoreBatch({...args,operationId:'r6-wrong'});
  assert.equal(wrong.ok,false);
  const rejected=[];
  for(const bad of [{...plan,jobs:[]},{...plan,targetInstanceId:'00000000-0000-4000-8000-000000000000'}]){
    const value=await RB.activateRestoreBatch({...args,plan:bad,outDir});
    assert.equal(value.ok,false);rejected.push(value.code);
  }
  assert.deepEqual(rejected,['restore_plan_incomplete','restore_plan_invalid']);
  assert.equal(digestFile(targetFile),pendingHash);assert.equal(LB.reconcileRestore(args).ok,true);
  const runCli=(command,extras=[])=>{
    const text=execFileSync(process.execPath,[join(repo,'06-workbench/scripts/local-batch.mjs'),command,'--data-dir',args.targetDir,'--backup',args.backupDir,'--ledger',args.ledgerPath,'--operation',args.operationId,...extras],{encoding:'utf8',cwd:join(repo,'06-workbench'),env:process.env});
    return JSON.parse(text.trim().split(/\r?\n/).at(-1));
  };
  const checked=runCli('restore-check');assert.equal(checked.writeState,'pending');assert.equal(digestFile(targetFile),pendingHash);
  const planFile=join(live,'restore-plan.json');fs.writeFileSync(planFile,JSON.stringify(plan),{flag:'wx'});
  const flags=['--plan',planFile,'--out-dir',outDir],activated=runCli('restore-activate',flags);
  assert.equal(activated.protectionVerified,true);
  const protection=LB.verifyBackup({backupDir:outDir});assert.equal(protection.ok,true);
  const readyHash=digestFile(targetFile),replayed=runCli('restore-activate',flags);
  assert.equal(replayed.replayed,true);assert.equal(digestFile(targetFile),readyHash);
  assert.equal(LB.reconcileRestore(args).ok,true);
  const ready=new DatabaseSync(targetFile,{readOnly:true});
  let readyTables;
  try {
    assert.equal(R.assertRestoreControl(ready).row.write_state,'ready');
    readyTables=checkedHistory(ready,true);
    assert.equal(ready.prepare("SELECT count(*) n FROM audit_operations WHERE action='restore.activate' AND state='succeeded'").get().n,1);
  }finally{ready.close();}
  assert.deepEqual(snapshot(file),srcBefore);
  assert.equal(digestFile(snapshotPath),sourceHash);
  save('restore',{sourceHash,plan,wrong:wrong.code,rejected,pendingTables,readyTables,protected:activated.protectionVerified,replayed:replayed.replayed,sourceAudit:receipt.source.auditInstanceId,targetAudit:receipt.target.auditInstanceId,sourceBatch:receipt.source.batchInstanceId,targetBatch:receipt.target.batchInstanceId});
}
function targetPost(){
  const request=read('target-voucher-request');
  const source=join(live,'data','workbench.db'),sourceBefore=snapshot(source);
  assert.deepEqual(A.listVouchers(account,{period}).map(v=>v.number).sort((a,b)=>a-b),[1,11,12]);
  const result=op('r6-target-post',()=>A.createVoucher(account,request));
  assert.equal(result.status,'posted');assert.equal(result.number,13);
  assert.deepEqual(result.entries.map(e=>[e.code,e.debit,e.credit]),[['1002',19.17,0],['5001',0,19.17]]);
  assert.deepEqual(currentLocks(),[]);assert.deepEqual(snapshot(source),sourceBefore);
  save('target-post',{result,receipt:receipt('r6-target-post'),trialBalance:A.trialBalance(account,period)});
}
try {
  const run = {install,success,replay:coldReplay,rollback,retry,components:bankAuxMemoryLocks,restore,'target-post':targetPost}[scenario];
  assert.ok(run,'未知第六环专项阶段 '+scenario);
  await run();
} finally {db.close();}
