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
      for (const selection of [{accountSetId:null}, {accountSetId:''}, {account_set_id:''}]) {
        assert.deepEqual((await call(client,name,selection)).structured,directory.structured);
      }
      const selected = await call(client,name,{accountSetId:own.id});
      assert.equal(selected.structured.scope,'account_set');
      assert.ok(selected.structured.projection.periodCount > 0);
      for (const selection of [{account_set_id:own.id}, {account_set_id:String(own.id)}, {accountSetId:'',account_set_id:own.id}]) {
        assert.deepEqual((await call(client,name,selection)).structured,selected.structured);
      }
      assert.equal((await call(client,name,{account_set_id:other.id})).structured.error,'finance_memory_session_conflict');
      const conflict = await call(client,name,{accountSetId:own.id,account_set_id:other.id});
      assert.equal(conflict.structured.error.code,'account_set_id_conflict');
      const reversed = await call(client,name,{accountSetId:other.id,account_set_id:own.id});
      assert.deepEqual(reversed.structured,conflict.structured);
      for (const invalid of [{accountSetId:'missing'}, {account_set_id:'missing'}]) {
        const reply = await call(client,name,invalid);
        assert.equal(reply.isError,true,reply.text);
        assert.equal(reply.structured.error.code,'account_set_id_invalid');
      }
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

test('宿主的总账查询在内置、历史和带令牌入口均限于绑定的物理账库', async t => {
  const fixture = fixtureEnv('finance-query-database-');
  const {root,env} = fixture;
  t.after(() => rmSync(root,{recursive:true,force:true}));
  for (const key of Object.keys(env)) if (/^(FINANCE_|WORKBENCH_|NODE_OPTIONS$|HOST$|PORT$)/i.test(key)) delete env[key];
  const period = '2026-01';
  const workbenches = [];
  const trace = join(root,'query-http.jsonl'), observer = join(root,'query-http.cjs');
  writeFileSync(trace,'');
  writeFileSync(observer,`require('node:diagnostics_channel').channel('undici:request:create').subscribe(({request})=>{
    if (!request.path.startsWith('/agent/model-tools/')) return;
    const headers = new Headers();
    for (let i=0;i<request.headers.length;i+=2) headers.set(request.headers[i],request.headers[i+1]);
    const row={path:request.path,tokenMatches:headers.get('authorization')==='Bearer synthetic-only',
      instance:headers.get('x-workbench-expected-database-instance'),enterprise:headers.get('x-workbench-expected-enterprise-key'),
      account:headers.get('x-workbench-expected-account-set')};
    require('node:fs').appendFileSync(process.env.QUERY_TEST_TRACE,JSON.stringify(row)+'\\n');
  });`);
  async function company(label, opening) {
    const dir = join(root,label), database = join(dir,'workbench.db');
    mkdirSync(dir);
    const web = await startServer({...fixture,env:{...env,HOST:'127.0.0.1',WORKBENCH_DATA_DIR:dir,FINANCE_DATABASE_PATH:database}});
    workbenches.push(web);
    const account = await post(web,'/api/account-sets',{name:'合成'+label,start_period:period,
      profileId:'small-2011-basic-v1',enterprise:{enterpriseKey:'SYNTHETIC-BOUND-'+label}});
    assert.equal(account.status,201);
    assert.equal(account.body.id,1);
    const balance = await fetch(web.base+'/api/account-sets/1/opening-balances',{method:'PUT',
      headers:{'content-type':'application/json'},body:JSON.stringify({items:[
        {code:'1002',debit:opening,credit:0},{code:'3001',debit:0,credit:opening},
      ]})});
    assert.equal(balance.status,200,await balance.text());
    return {database,web,opening};
  }
  let a,b;
  try {
    a = await company('A',171.54);
    b = await company('B',692.83);
    const queries = [
      ['ledger_query',{accountSetId:1,period,code:'1002'}],
      ['finance_query',{accountSetId:1,nodeId:'ledger.general',period,params:{code:'1002'}}],
    ];
    for (const mode of ['builtin','legacy','token']) {
      for (const scenario of ['unbound','own','other']) {
        const workspace = join(root,mode+'-'+scenario);
        const endpoint = scenario==='other' ? b.web.base : a.web.base;
        const args = ['--host','claude-code','--node',process.execPath,'--database',a.database,'--api-base',endpoint,'--out',workspace];
        if (mode!=='legacy') args.push('--model-backend','builtin');
        execFileSync(process.execPath,[join(WORKBENCH,'scripts/finance-host-config.mjs'),...args],{env,windowsHide:true});
        if (scenario!=='unbound') {
          execFileSync(process.execPath,[join(workspace,'start-business-session.mjs'),'--account-set-id','1','--period',period,'--prepare-only'],{cwd:workspace,env,windowsHide:true});
        }
        const config = JSON.parse(readFileSync(join(workspace,'.mcp.json'),'utf8')).mcpServers.finance;
        const client = new McpStdioClient(config.args[0],{cwd:workspace,env:{...env,...config.env,
          QUERY_TEST_TRACE:trace,NODE_OPTIONS:'--require '+JSON.stringify(observer.replaceAll('\\','/')),
          ...(mode==='token'?{FINANCE_API_TOKEN:'synthetic-only'}:{})}}).start();
        try {
          if (mode==='builtin' && scenario==='other') {
            await assert.rejects(client.initialize(),/finance_workbench_database_mismatch/);
            continue;
          }
          await client.initialize();
          if (scenario==='unbound') {
            assert.equal((await client.call('finance_query_catalog',{})).isError,false);
            for (const context of ['account_context','finance_context_resolve']) {
              assert.equal((await client.call(context,{})).structured.error,'finance_memory_session_required');
            }
          }
          for (const [name,input] of queries) {
            const start = readFileSync(trace).length;
            const reply = await client.call(name,input);
            const requests = readFileSync(trace).subarray(start).toString().split(/\r?\n/).filter(Boolean).map(JSON.parse);
            if (scenario==='own') {
              assert.equal(reply.isError,false,reply.text);
              assert.equal(reply.structured.accountSetId,1);
              assert.equal(reply.structured.projection.openingDebit,a.opening);
              if (mode==='builtin') assert.deepEqual(requests,[]);
              else {
                const session = JSON.parse(readFileSync(config.env.FINANCE_BUSINESS_SESSION,'utf8'));
                assert.deepEqual(requests,[{path:'/agent/model-tools/'+name,tokenMatches:mode==='token',
                  instance:session.scope.databaseInstanceId,enterprise:session.scope.enterpriseKey,account:'1'}]);
              }
            } else {
              assert.equal(reply.isError,true,reply.text);
              assert.equal(reply.structured.error,scenario==='unbound'?'finance_memory_session_required':'backend_http_error');
              assert.equal(reply.structured.projection,undefined);
              assert.equal(reply.structured.localRef,undefined);
              assert.deepEqual(requests,[]);
            }
          }
        } finally { await client.close(); }
      }
    }
  } finally { for (const web of workbenches.reverse()) await web.close(); }
});
