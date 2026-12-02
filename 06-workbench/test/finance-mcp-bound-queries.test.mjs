import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { McpStdioClient } from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import { WORKBENCH, fixtureEnv, post, startServer } from './local-audit-http.test.mjs';

function businessState(database) {
  const db = new DatabaseSync(database, {readOnly:true});
  try {
    db.exec('BEGIN');
    return db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(({name,sql}) => {
      const rows = db.prepare('SELECT * FROM "' + name.replaceAll('"','""') + '"').all();
      const digest = createHash('sha256').update(JSON.stringify(rows.map(row => JSON.stringify(row)).sort())).digest('hex');
      return {name, sql, count:rows.length, digest};
    });
  } finally { db.close(); }
}

test('宿主限定单一账套，换企业在新进程查询同一份账库', async () => {
  const fixture = fixtureEnv('finance-bound-queries-'), {root,env} = fixture;
  for (const key of Object.keys(env)) if (/^(FINANCE_|WORKBENCH_|NODE_OPTIONS$|HOST$|PORT$)/i.test(key)) delete env[key];
  const data = join(root,'data'), database = join(data,'workbench.db');
  Object.assign(env, {HOST:'127.0.0.1', WORKBENCH_DATA_DIR:data, FINANCE_DATABASE_PATH:database});
  mkdirSync(data);
  const web = await startServer(fixture);
  const accounts = [];
  const trace = join(root,'model-http.log'), observer = join(root,'requests.cjs');
  writeFileSync(trace,'');
  writeFileSync(observer,`const fs=require('node:fs'),{channel}=require('node:diagnostics_channel');
    for(const event of ['undici:request:create','http.client.request.start'])
      channel(event).subscribe(({request})=>fs.appendFileSync(process.env.QUERY_TEST_TRACE,request.path+'\\n'));`);
  const period = '2026-01';
  let live, webClosed = false;
  function prepare(label, accountSetId) {
    const cwd = join(root,label), entry = join(cwd,'start-business-session.mjs');
    execFileSync(process.execPath,[join(WORKBENCH,'scripts/finance-host-config.mjs'),'--host','claude-code','--node',process.execPath,
      '--database',database,'--api-base',web.base,'--model-backend','builtin','--out',cwd], {env,windowsHide:true});
    execFileSync(process.execPath,[entry,'--account-set-id',String(accountSetId),'--period',period,'--prepare-only'],{cwd,env,windowsHide:true});
    const config = JSON.parse(readFileSync(join(cwd,'.mcp.json'),'utf8')).mcpServers.finance;
    return {cwd, entry, config};
  }
  async function connect(host) {
    const client = new McpStdioClient(host.config.args[0],{cwd:host.cwd,env:{...env,...host.config.env,QUERY_TEST_TRACE:trace,
      NODE_OPTIONS:'--require '+JSON.stringify(observer.replaceAll('\\','/'))}}).start();
    live = client;
    assert.equal((await client.initialize()).result.serverInfo.name,'finance-mcp');
    return client;
  }
  const call = (client, name, args) => client.call(name,{...args,operationId:randomUUID()});
  async function check(client, own, other) {
    const ok = await call(client,'book_import_batch',{batchId:own.batchId});
    assert.equal(ok.structured.ok,true,ok.text);
    assert.equal(ok.structured.accountSetId,own.id);
    assert.equal(ok.structured.projection.batchStatus,'completed');
    const denied = await call(client,'book_import_batch',{batchId:other.batchId});
    assert.equal(denied.isError,true,denied.text);
    assert.equal(denied.structured.error.code,'model_scope_mismatch',denied.text);
    assert.equal(denied.structured.localRef,undefined);
    assert.equal(denied.structured.projection,undefined);
    for(const name of ['account_context','finance_context_resolve']){
      const directory = await call(client,name,{});
      assert.equal(directory.structured.scope,'global',directory.text);
      assert.deepEqual(directory.structured.projection.accountSetIds,[own.id]);
      assert.equal(directory.structured.projection.accountSetCount,1);
      const next = await call(client,name,{offset:1,limit:1});
      assert.deepEqual(next.structured.projection.accountSetIds,[]);
      assert.equal((await call(client,name,{accountSetId:other.id})).structured.error,'finance_memory_session_conflict');
    }
    const ownLedger = await call(client,'ledger_query',{accountSetId:own.id,period,code:'1002'});
    assert.equal(ownLedger.structured.ok,true,ownLedger.text);
    assert.equal(ownLedger.structured.accountSetId,own.id);
    assert.equal((await call(client,'ledger_query',{accountSetId:other.id,period,code:'1002'})).structured.error,'finance_memory_session_conflict');
    return ownLedger.structured.localRef;
  }
  try {
    for (const [key,label] of [['A','甲'],['B','乙']]) {
      const enterpriseKey='SYNTHETIC-QUERY-'+key, batchId='import-'+key;
      const meta={name:'合成查询'+label,start_period:period,accounting_standard:'小企业会计准则',profileId:'small-2011-basic-v1'};
      const created=await post(web,'/api/account-sets',{...meta,enterprise:{enterpriseKey}});
      assert.equal(created.status,201,JSON.stringify(created.body));
      const imported=await post(web,'/api/import/incremental',{mode:'append',accountSetId:created.body.id,
        source:{system:'scope-test',enterpriseKey},batchId,confirmNewBinding:true,dryRun:false,profileId:meta.profileId,
        payload:{account_set:meta,vouchers:[]}});
      assert.equal(imported.body.status,'applied',JSON.stringify(imported.body));
      assert.equal(imported.body.batch.status,'completed');
      accounts.push({id:created.body.id,batchId});
    }
    const [a,b]=accounts, first=prepare('work-a',a.id), second=prepare('work-b',b.id);
    const before=businessState(database);
    const clientA=await connect(first), firstPid=clientA.child.pid;
    const firstRef=await check(clientA,a,b);
    const change=spawnSync(process.execPath,[first.entry,'--account-set-id',String(b.id),'--period',period,'--prepare-only'],{cwd:first.cwd,env,encoding:'utf8',windowsHide:true});
    assert.notEqual(change.status,0);
    assert.match(change.stderr,/host_business_binding_immutable/);
    const session=first.config.env.FINANCE_BUSINESS_SESSION, saved=session+'.saved';
    renameSync(session,saved);
    try {
      assert.equal((await call(clientA,'period_list',{accountSetId:a.id})).structured.error,'finance_memory_session_restart_required');
    } finally {renameSync(saved,session);}
    assert.equal((await call(clientA,'period_list',{accountSetId:a.id})).structured.error,'finance_memory_session_restart_required');
    await clientA.close(); live=undefined;
    await web.close(); webClosed=true;
    const clientB=await connect(second);
    assert.notEqual(clientB.child.pid,firstPid);
    const secondRef=await check(clientB,b,a);
    assert.match(firstRef,/^finref_/); assert.match(secondRef,/^finref_/); assert.notEqual(secondRef,firstRef);
    assert.deepEqual(businessState(database),before);
    assert.equal(readFileSync(trace,'utf8'),'');
  } finally {
    if(live)await live.close();
    if(!webClosed)await web.close();
    rmSync(root,{recursive:true,force:true});
  }
});
