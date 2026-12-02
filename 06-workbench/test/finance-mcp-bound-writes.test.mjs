import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { McpStdioClient } from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import { acquireWriteResources, releaseWriteResources } from '../server/local-write-lock.mjs';
import { fixtureEnv, post, startServer, WORKBENCH } from './local-audit-http.test.mjs';

const period = '2026-01';
const accountSetId = 1;
const operations = [
  ['account_create', {code:'100201',name:'合成银行明细',category:'资产',direction:'debit'}],
  ['opening_balance_set', {items:[{code:'100201',debit:120.53,credit:0},{code:'3001',debit:0,credit:120.53}]}],
  ['asset_create', {name:'合成资产',original_cost:1200,residual_rate:0,useful_life_months:12,start_period:period}],
  ['asset_update', {assetId:1,patch:{name:'合成改名',useful_life_months:10}}],
  ['auxiliary_entity_create', {kind:'project',code:'P01',name:'合成项目',requestId:'project01'}],
  ['auxiliary_entity_update', {entityId:1,name:'合成新项目名',reason:'合成更名依据'}],
  ['auxiliary_requirement_set', {code:'100201',project:true,reason:'合成科目要求'}],
  ['auxiliary_allocate', {openingCode:'100201',allocations:[{projectId:1,debit:120.53}],requestId:'alloc01',reason:'合成期初分配'}],
];
// 首次查询来自 SQLite 列顺序，原生重放按审计快照的键序重建。数组顺序与每个字段值都参与比较。
const sha = value => createHash('sha256').update(JSON.stringify(value,(_key,item)=>
  item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])) : item)).digest('hex');
const readJson = file => JSON.parse(readFileSync(file,'utf8'));
const lines = file => existsSync(file) ? readFileSync(file,'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse) : [];

// 在合成宿主进程内尝试打开已经发给模型的回执，只记录归属检查，无原文跨入口传递。
function probe(root) {
  const file = join(root,'observe.mjs');
  const entry = pathToFileURL(join(WORKBENCH,'server/finance-model-entry.mjs')).href;
  writeFileSync(file,`import {appendFileSync} from 'node:fs';
    import {channel} from 'node:diagnostics_channel';
    import {createHash} from 'node:crypto';
    import {readLocalReference} from ${JSON.stringify(entry)};
    const save=(file,value)=>appendFileSync(file,JSON.stringify(value)+'\\n');
    const digest=${sha.toString()};
    channel('undici:request:create').subscribe(({request})=>{
      if(request.path.startsWith('/agent/')){
        const h=new Headers();for(let i=0;i<request.headers.length;i+=2)h.set(request.headers[i],request.headers[i+1]);
        save(process.env.TEST_WRITE_HTTP,{path:request.path,authenticated:h.get('authorization')==='Bearer synthetic-token'});
      }
    });
    const write=process.stdout.write;
    process.stdout.write=function(chunk,...rest){
      const message=JSON.parse(String(chunk)),value=message.result?.structuredContent;
      if(value?.localRef){
        const binding={ref:value.localRef,accountSetId:value.accountSetId,operation:value.operation};
        try{const raw=readLocalReference(binding);
          save(process.env.TEST_WRITE_REFS,{ref:value.localRef,digest:digest(raw.value)});
        }catch(error){save(process.env.TEST_WRITE_REFS,{ref:value.localRef,error:error.code});}
      }
      return write.call(this,chunk,...rest);
    };`);
  return '--import='+pathToFileURL(file).href;
}

function child(entry, args, env, cwd=WORKBENCH) {
  return execFileSync(process.execPath,[entry,...args],{cwd,env,windowsHide:true,stdio:'pipe'});
}

function newHost(workspace, database, apiBase, mode, env, bind=true) {
  const args = ['--host','claude-code','--node',process.execPath,'--database',database,'--api-base',apiBase,'--out',workspace];
  if (mode !== 'legacy') args.push('--model-backend','builtin');
  child(join(WORKBENCH,'scripts/finance-host-config.mjs'),args,env);
  if (bind) child(join(workspace,'start-business-session.mjs'),['--account-set-id','1','--period',period,'--prepare-only'],env,workspace);
  return readJson(join(workspace,'.mcp.json')).mcpServers.finance;
}

function readState(database) {
  const db = new DatabaseSync(database,{readOnly:true});
  try {
    db.exec('BEGIN');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    const business = {};
    for(const table of ['accounts','opening_balances','asset_cards','aux_entities','aux_allocations','aux_requirements','aux_operations','aux_receipts']){
      business[table] = db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all();
    }
    const receipts = db.prepare(`SELECT operation_id,attempt,action,state,actor,scope_token,request_digest,targets_json,receipt_json
      FROM audit_operations WHERE operation_id LIKE 'step5.%' ORDER BY operation_id`).all().map(({receipt_json,...op})=>{
        const receipt = JSON.parse(receipt_json);
        return {...op,resultDigest:receipt.resultDigest,resultRefs:receipt.resultRefs,terminalState:receipt.state};
      });
    const installed = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='business_memory_state'").get();
    const memory = installed ? db.prepare('SELECT account_set_id,enterprise_key,period,revision,summary_json FROM business_memory_state ORDER BY account_set_id,period').all() : [];
    return {business,receipts,memory};
  } finally { db.close(); }
}

async function seed(fixture) {
  const data=fixture.env.WORKBENCH_DATA_DIR, database=join(data,'workbench.db');
  const web=await startServer(fixture);
  try {
    for(const key of ['A','B']){
      const result=await post(web,'/api/account-sets',{name:'合成企业'+key,profileId:'small-2011-basic-v1',start_period:period,
        enterprise:{enterpriseKey:'SYNTHETIC-WRITE-'+key}});
      assert.equal(result.status,201,JSON.stringify(result.body));
    }
  } finally {await web.close();}
  child(join(WORKBENCH,'scripts/local-auxiliary.mjs'),['install','--db',database,'--out',join(fixture.root,'before-aux')],fixture.env);
  return database;
}

async function scenario(fixture, seedDatabase, mode, observer) {
  const root=join(fixture.root,mode), data=join(root,'data'), database=join(data,'workbench.db');
  mkdirSync(data,{recursive:true});
  copyFileSync(seedDatabase,database);
  const env={...fixture.env,STEP0_FIXTURE_STAGE:'write-web',WORKBENCH_DATA_DIR:data,FINANCE_DATABASE_PATH:database};
  let web=await startServer({root,env});
  let client, session;
  const trace=join(root,'http.jsonl'), refs=join(root,'refs.jsonl'), samples=[];
  async function connect(label) {
    const workspace=join(root,label), conf=newHost(workspace,database,web.base,mode,env);
    session=readJson(conf.env.FINANCE_BUSINESS_SESSION);
    const hostEnv={...env,...conf.env,STEP0_FIXTURE_STAGE:'write-'+label,WORKBENCH_DATA_DIR:join(root,'unselected'),TEST_WRITE_HTTP:trace,TEST_WRITE_REFS:refs,
      NODE_OPTIONS:env.NODE_OPTIONS+' '+observer,...(mode==='token'&&{FINANCE_API_TOKEN:'synthetic-token'})};
    client=new McpStdioClient(conf.args[0],{cwd:workspace,env:hostEnv,timeoutMs:30000}).start();
    const init=await client.initialize('synthetic-bound-writes');
    assert.equal(init.result.protocolVersion,'2025-06-18');
  }
  try {
    await connect('host');
    async function call(name, args, operationId, {error=false, target=accountSetId}={}) {
      const wire=await client.rpc('tools/call',{name,arguments:{accountSetId:target,...args,operationId}});
      const value=wire.result.structuredContent;
      assert.equal(wire.result.isError===true,error,JSON.stringify(value));
      assert.deepEqual(JSON.parse(wire.result.content[0].text),value);
      const record=readJson(join(session.auditDir,wire.result._meta.financeCall.callId,'end.json'));
      let digest;
      if(value.localRef){
        assert.match(value.localRef,/^finref_[a-f0-9]{48}$/);
        const lookup={ref:value.localRef,accountSetId,operation:name};
        const local=lines(refs).find(row=>row.ref===value.localRef);
        const webResult=await post(web,'/api/finance-output/read',lookup);
        if (mode === 'builtin') {
          assert.deepEqual([webResult.status, webResult.body.error],[400,'output_policy_ref_unknown']);
          assert.match(local?.digest, /^[0-9a-f]{64}$/);
          digest=local.digest;
        } else {
          assert.equal(webResult.status,200,JSON.stringify(webResult.body));
          assert.equal(local?.error,'output_policy_ref_unknown');
          digest=sha(webResult.body.value);
        }
      }
      if(value.tool)assert.equal(record.nativeOperationId,operationId);
      samples.push({name,operationId,result:{...value,...(value.localRef&&{localRef:'verified:'+digest})},nativeOperationId:record.nativeOperationId});
      return value;
    }
    const oldRefs=[];
    for(const [name,args] of operations){
      const result=await call(name,args,'step5.'+name);
      assert.equal(result.applied,true,JSON.stringify(result));
      assert.ok(result.localRef);
      oldRefs.push({operation:name,accountSetId,ref:result.localRef});
    }
    for(const [i,[name,args]] of operations.entries()){
      const result=await call(name,args,'step5.'+name);
      assert.equal(result.applied,true,JSON.stringify(result));
      assert.deepEqual(samples.at(-1),samples[i]);
    }
    const conflict=await call('account_create',{...operations[0][1],name:'合成不同请求'},'step5.account_create',{error:true});
    assert.equal(conflict.error.code,'audit_operation_conflict');
    const denied=await call('auxiliary_allocate',{...operations[7][1],requestId:'wrong',allocations:[{projectId:9999,debit:100}]},'step5.rollback',{error:true});
    assert.equal(denied.error.code,'aux_dimension_invalid');
    const foreign=await call('account_create',operations[0][1],'step5.foreign',{error:true,target:2});
    assert.equal(foreign.error,'finance_memory_session_conflict');
    const lockDb=new DatabaseSync(database);
    try {
      const held=acquireWriteResources(lockDb,['account-set:1']);
      try {
        const busy=await call('account_create',{...operations[0][1],code:'100203'},'step5.busy',{error:true});
        // 旧模型边界将这项持锁拒绝投影为 operation_failed；账库内不会新增科目或成功回执。
        assert.equal(busy.error.code,'operation_failed');
      } finally {releaseWriteResources(lockDb,held);}
    } finally {lockDb.close();}
    const result=readState(database);
    assert.deepEqual(result.business.asset_cards.map(row=>[row.name,row.useful_life_months]),[['合成改名',10]]);
    assert.equal(result.business.accounts.filter(row=>row.code==='100201').length,1);
    assert.equal(result.business.accounts.filter(row=>row.code==='100203').length,0);
    assert.equal(result.business.aux_allocations.length,1);
    assert.equal(result.business.aux_allocations[0].debit_cents,12053);
    assert.equal(result.business.aux_entities.length,1);
    assert.equal(result.business.aux_operations.length,4);
    assert.equal(result.receipts.filter(row=>row.state==='succeeded').length,8);
    assert.ok(result.memory.some(row=>row.account_set_id===1&&row.period===period&&row.revision>0));
    assert.equal(existsSync(join(root,'unselected','workbench.db')),false);
    const requests=lines(trace);
    assert.equal(requests.length,mode === 'builtin' ? 0 : 19);
    assert.ok(requests.every(row=>row.path.startsWith('/agent/model-tools/')&&row.authenticated===(mode==='token')));
    const baseline={samples:[...samples],...result};
    if(mode!=='builtin')return {baseline};

    // 第二张卡片保留原值。第一张已改名和寿命，构成同一重建函数的正反例。
    const extra={...operations[2][1],name:'合成未修改卡片'};
    await call('asset_create',extra,'step5.untouched');
    const savedExtra=samples.at(-1);
    const initial=readState(database);
    const auditBefore={};
    for(const [name] of operations){
      const id='step5.'+name;
      const receipt=JSON.parse(child(join(WORKBENCH,'scripts/local-audit.mjs'),['operation','--db',database,'--operation',id],env));
      assert.equal(receipt.durability,'committed');
      assert.equal(receipt.receipt.operationId,id);
      auditBefore[id]=receipt;
    }
    await client.close();
    await web.close();
    web=await startServer({root,env:{...env,STEP0_FIXTURE_STAGE:'write-restart-web'}});
    await connect('restart');
    for(const ref of oldRefs){
      const denied=await post(web,'/api/finance-output/read',ref);
      assert.equal(denied.status,400);
      assert.equal(denied.body.error,'output_policy_ref_unknown');
    }
    const restarted={};
    for(const [i,[name,args]] of operations.entries()){
      const canRebuild=['account_create','opening_balance_set','asset_update'].includes(name);
      const value=await call(name,args,'step5.'+name,{error:!canRebuild});
      if(canRebuild)assert.deepEqual(samples.at(-1),baseline.samples[i]);
      else {
        assert.equal(value.error.code,'audit_result_unavailable',JSON.stringify(value));
        assert.equal(value.applied,true);
        assert.equal(value.needsLocalReview,true);
        assert.equal(value.localRef,null);
      }
      restarted[name]=samples.at(-1);
      const id='step5.'+name;
      const receipt=JSON.parse(child(join(WORKBENCH,'scripts/local-audit.mjs'),['operation','--db',database,'--operation',id],env));
      assert.deepEqual(receipt,auditBefore[id]);
    }
    await call('asset_create',extra,'step5.untouched');
    assert.deepEqual(samples.at(-1),savedExtra);
    const afterReplay=readState(database);
    assert.deepEqual(afterReplay.business,initial.business);
    assert.deepEqual(afterReplay.receipts,initial.receipts);
    await call('account_create',{...operations[0][1],code:'100204'},'step5.nextaccount');
    await call('opening_balance_set',{items:[{code:'1002',debit:9,credit:0},{code:'3001',debit:0,credit:129.53}]},'step5.nextopening');
    const edited=readState(database), afterEdit={};
    for(const [name,args] of operations.slice(0,2)){
      const value=await call(name,args,'step5.'+name,{error:true});
      assert.equal(value.error.code,'audit_result_unavailable',JSON.stringify(value));
      assert.equal(value.applied,true);
      afterEdit[name]=samples.at(-1);
    }
    const final=readState(database);
    assert.deepEqual(final.business,edited.business);
    assert.deepEqual(final.receipts,edited.receipts);
    return {baseline,recovery:{restarted,untouchedAsset:savedExtra,afterEdit,audit:auditBefore}};
  } finally {await client?.close(); await web.close();}
}

test('八项写入的工作台回执、同号重放及重启后的原文恢复范围', async () => {
  const fixture=fixtureEnv('finance-bound-writes-');
  const {env,root}=fixture;
  for(const key of Object.keys(env))if(/^(FINANCE_|WORKBENCH_|NODE_OPTIONS$|HOST$|PORT$)/i.test(key))delete env[key];
  Object.assign(env,{HOST:'127.0.0.1',WORKBENCH_DATA_DIR:join(root,'seed'),STEP0_FIXTURE_STAGE:'bound-writes',
    NODE_OPTIONS:'--require '+JSON.stringify(join(WORKBENCH,'test/helpers/refactor-baseline-clock.cjs').replaceAll('\\','/'))});
  const evidence=process.env.STEP3_WRITE_EVIDENCE;
  try {
    const database=await seed(fixture), observer=probe(root);
    const {baseline:old}=await scenario(fixture,database,'legacy',observer);
    let retained;
    if(evidence) {
      mkdirSync(evidence,{recursive:true});retained=mkdtempSync(join(evidence,'old-'));
      writeFileSync(join(retained,'baseline.json'),JSON.stringify(old,null,2)+'\n');
      console.log('合成样本',retained);
    }
    if(process.argv.includes('--old-only'))return;
    const builtin=await scenario(fixture,database,'builtin',observer);
    assert.deepEqual(builtin.baseline,old);
    if(retained)writeFileSync(join(retained,'restart.json'),JSON.stringify(builtin.recovery,null,2)+'\n');
    const token=await scenario(fixture,database,'token',observer);
    assert.deepEqual(token.baseline,old);
  } finally {rmSync(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
});

test('工作台关闭时宿主复用本库模块，错库与复核角色在写入前被拒绝', {skip:process.argv.includes('--old-only')}, async () => {
  const fixture=fixtureEnv('finance-offline-bound-writes-');
  const {root,env}=fixture;
  for (const key of Object.keys(env)) if (/^(FINANCE_|WORKBENCH_|NODE_OPTIONS$|PORT$)/i.test(key)) delete env[key];
  Object.assign(env,{HOST:'127.0.0.1',WORKBENCH_DATA_DIR:join(root,'Selected')});
  const trace=join(root,'requests'), refs=join(root,'refs');
  let client, web;
  try {
    const database=await seed(fixture), observer=probe(root);
    const otherDir=join(root,'Other');
    mkdirSync(otherDir);
    const otherFile=join(otherDir,'workbench.db');
    copyFileSync(database,otherFile);
    web=await startServer(fixture);
    const offline=web.base;
    await web.close(); web=undefined;
    const alias=join(root,'sELECTED','workbench.db');
    const acceptedPath=process.platform==='win32' && existsSync(alias) ? alias : database;
    async function start(label,mode,base,overrides={},bind=true) {
      const workspace=join(root,label), conf=newHost(workspace,database,base,mode,env,bind);
      client=new McpStdioClient(conf.args[0],{cwd:workspace,env:{...env,...conf.env,
        TEST_WRITE_HTTP:trace,TEST_WRITE_REFS:refs,NODE_OPTIONS:observer,...overrides},timeoutMs:30000}).start();
      return client.initialize('synthetic-write-boundary');
    }
    const earlyAccounting='--import='+pathToFileURL(join(WORKBENCH,'server/accounting.mjs')).href;
    const args={accountSetId:1, ...operations[0][1], operationId:'offline.bound'};
    await start('same-first','builtin',offline,{WORKBENCH_DATA_DIR:dirname(database),FINANCE_DATABASE_PATH:acceptedPath,
      NODE_OPTIONS:observer+' '+earlyAccounting});
    const success=await client.call('account_create',args);
    assert.equal(success.structured.applied,true,success.text);
    assert.match(lines(refs).find(row=>row.ref===success.structured.localRef).digest,/^[0-9a-f]{64}$/);
    await client.close();
    const saved=readState(database), foreign=readState(otherFile);
    assert.equal(saved.business.accounts.some(row=>row.code===args.code),true);
    assert.equal(foreign.business.accounts.some(row=>row.code===args.code),false);

    // 合成故障只在实际 INSERT 之后改写本工作区的会话。提交检查必须仍可回滚刚写的科目。
    const switcher=join(root,'switch-after-insert.mjs'), observed=join(root,'before-commit.json');
    writeFileSync(switcher,`import {readFileSync,writeFileSync} from 'node:fs';
      import {DatabaseSync} from 'node:sqlite';
      const prepare=DatabaseSync.prototype.prepare;
      DatabaseSync.prototype.prepare=function(sql,...rest){
        const statement=prepare.call(this,sql,...rest);
        if (!sql.trimStart().startsWith('INSERT INTO accounts ')) return statement;
        const execute=statement.run.bind(statement);
        statement.run=(...values)=>{
          const result=execute(...values);
          if(values[1]==='100208'){
            const path=process.env.FINANCE_BUSINESS_SESSION;
            const s=JSON.parse(readFileSync(path,'utf8'));
            s.scope.accountSetId=2; s.scope.enterpriseKey='SYNTHETIC-WRITE-B';
            writeFileSync(path,JSON.stringify(s));
            writeFileSync(process.env.WRITE_FENCE_PROBE,JSON.stringify({transaction:this.isTransaction,
              rows:prepare.call(this,'SELECT count(*) n FROM accounts WHERE code=? AND account_set_id=1').get(values[1]).n}));
          }
          return result;
        };
        return statement;
      };`);
    await start('commit-scope','builtin',offline,{NODE_OPTIONS:observer+' --import='+pathToFileURL(switcher).href,
      WRITE_FENCE_PROBE:observed});
    const changed=await client.call('account_create',{...args,code:'100208',operationId:'offline.scope_change'});
    assert.equal(changed.isError,true,changed.text);
    assert.deepEqual(readJson(observed),{transaction:true,rows:1});
    assert.deepEqual(readState(database).business,saved.business);
    await client.close();

    await start('other-first','builtin',offline,{WORKBENCH_DATA_DIR:otherDir,NODE_OPTIONS:observer+' '+earlyAccounting});
    const rejected=await client.call('account_create',{...args,code:'100203',operationId:'offline.wrong_loaded'});
    assert.equal(rejected.structured.error,'finance_workbench_database_mismatch',rejected.text);
    await client.close();

    await start('review','builtin',offline,{FINANCE_DIRECT_ROLE:'delivery_reviewer'});
    const listed=(await client.rpc('tools/list')).result.tools;
    assert.ok(listed.every(tool=>!['account_create','voucher_post'].includes(tool.name)));
    const review=await client.call('account_create',{...args,code:'100203',operationId:'offline.review'});
    assert.equal(review.structured.error,'tool_not_available',review.text);
    await client.close();

    web=await startServer({root,env:{...env,WORKBENCH_DATA_DIR:otherDir,FINANCE_DATABASE_PATH:otherFile}});
    await assert.rejects(start('wrong-builtin','builtin',web.base),/finance_workbench_database_mismatch/);
    await client.close();
    for (const mode of ['legacy','token']) {
      await start('wrong-'+mode,mode,web.base,mode==='token'?{FINANCE_API_TOKEN:'synthetic-token'}:{});
      const denied=await client.call('account_create',{...args,code:'100203',operationId:'wrong.'+mode});
      assert.equal(denied.structured.error,'backend_http_error',denied.text);
      await client.close();
    }
    assert.deepEqual(lines(trace),[]);
    assert.deepEqual(readState(database),saved);
    assert.deepEqual(readState(otherFile),foreign);
    await web.close();
    web=await startServer(fixture);
    await start('unbound-operator','builtin',web.base,{},false);
    const unboundAccount=await client.call('account_create',{...args,code:'100205',operationId:'unbound.builtin'});
    const unboundAsset=await client.call('asset_create',{accountSetId,...operations[2][1],operationId:'unbound.asset'});
    const unboundVoucher=await client.call('voucher_create',{accountSetId,period,voucher_date:'2026-01-08',
      entries:[{code:'1002',debit:27.5},{code:'1001',credit:27.5}],operationId:'unbound.voucher'});
    for (const reply of [unboundAccount, unboundAsset, unboundVoucher]) {
      assert.equal(reply.structured.error,'finance_memory_session_required',reply.text);
    }
    assert.deepEqual(lines(trace),[]);
    assert.deepEqual(readState(database),saved);
    const rejectedDb=new DatabaseSync(database,{readOnly:true});
    try {assert.equal(rejectedDb.prepare("SELECT count(*) n FROM audit_operations WHERE operation_id LIKE 'unbound.%'").get().n,0);}
    finally {rejectedDb.close();}
    await client.close();
    for (const [mode,code] of [['legacy','100206'],['token','100207']]) {
      await start('unbound-'+mode,mode,web.base,mode==='token'?{FINANCE_API_TOKEN:'synthetic-token'}:{},false);
      const compatible=await client.call('account_create',{...args,code,operationId:'unbound.'+mode});
      assert.equal(compatible.structured.applied,true,compatible.text);
      assert.deepEqual(lines(trace).at(-1),{path:'/agent/model-tools/account_create',authenticated:mode==='token'});
      await client.close();
    }
  } finally {
    await client?.close(); await web?.close();
    rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:100});
  }
});
