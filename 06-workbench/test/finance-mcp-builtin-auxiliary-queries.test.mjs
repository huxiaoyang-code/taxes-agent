import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { McpStdioClient } from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import { callBuiltinFinanceQuery } from '../server/finance-mcp-facade.mjs';
import { readLocalReference } from '../server/finance-model-entry.mjs';
import { WORKBENCH, fixtureEnv, post } from './local-audit-http.test.mjs';
import { syntheticVoucherEvidence } from './helpers/synthetic-posting-evidence.mjs';

const period = '2026-01';
const privateName = '合成往来私有名称';
const names = ['auxiliary_entities', 'auxiliary_entries', 'auxiliary_ledger', 'auxiliary_party'];

function readDatabase(file, read) {
  const db = new DatabaseSync(file, {readOnly:true});
  try {
    db.exec('BEGIN');
    return read(db);
  } finally { db.close(); }
}

function fingerprint(file) {
  return readDatabase(file, db => {
    const digest = createHash('sha256');
    for (const table of db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' ORDER BY name").all()) {
      const rows = db.prepare('SELECT * FROM "' + table.name.replaceAll('"','""') + '"').all();
      digest.update(JSON.stringify([table, rows.map(row => JSON.stringify(row)).sort()]));
    }
    return digest.digest('hex');
  });
}

async function startWorkbench(cwd, env, port = 0) {
  // 通过测试子进程的标准输入触发服务自己的退出处理，使 Windows 也能按同一端口重启。
  const stop = 'process.stdin.resume(); process.stdin.once("end", () => process.emit("SIGTERM"))';
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(stop),
    join(WORKBENCH, 'server/server.mjs')], {cwd, env:{...env, PORT:String(port)}, windowsHide:true, stdio:'pipe'});
  const closed = once(child, 'close');
  let stdout = '', stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  async function close() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 5000);
    try { assert.deepEqual(await closed, [0,null], stderr); } finally { clearTimeout(timer); }
  }
  try {
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('合成工作台启动超时 ' + stderr)), 15000);
      closed.then(() => { clearTimeout(timer); reject(Error(stderr || stdout)); }, reject);
      child.stdout.on('data', chunk => {
        stdout += chunk;
        const address = stdout.match(/http:\/\/127\.0\.0\.1:\d+\//);
        if (address) { clearTimeout(timer); resolve(new URL(address[0]).origin); }
      });
    });
    return {base, close};
  } catch (error) { await close(); throw error; }
}

async function submit(web, path, body, status = 200) {
  const reply = await post(web, path, body);
  assert.equal(reply.status, status, JSON.stringify(reply.body));
  return reply.body;
}

const auxPath = (id, action) => '/api/account-sets/' + id + '/auxiliary/' + action;
const readPage = (web, id, query) => submit(web, auxPath(id, query.action), query.args);

async function createParty(web, id, label) {
  const {result} = await submit(web, auxPath(id, 'entity-create'), {
    kind:'party', code:label, name:privateName + label, requestId:randomUUID(),
  });
  return result.id;
}

async function allocate(web, id, entryId, partyId, amount) {
  await submit(web, auxPath(id, 'allocate'), {
    entryId, allocations:[{partyId, debit:amount}], requestId:randomUUID(), reason:'合成往来分配',
  });
}

async function recordSale(web, database, source, id, partyId, amount) {
  const voucher = await submit(web, '/api/account-sets/' + id + '/vouchers', syntheticVoucherEvidence({
    period, voucher_date:period + '-15', summary:privateName, status:'posted',
    entries:[{code:'1122', debit:amount}, {code:'5001', credit:amount}],
  }, source), 201);
  assert.equal(voucher.status, 'posted');
  const entries = readDatabase(database, db => db.prepare(
    'SELECT id FROM voucher_entries WHERE voucher_id=? ORDER BY line_no').all(voucher.id));
  assert.equal(entries.length, 2);
  await allocate(web, id, entries[0].id, partyId, amount);
  return {voucherId:voucher.id, debitId:entries[0].id, creditId:entries[1].id, amount};
}

async function seed(web, database, source, label, amount) {
  const {id} = await submit(web, '/api/account-sets', {name:'合成企业' + label, start_period:period,
    enterprise:{enterpriseKey:'SYNTHETIC-AUX-' + label}, profileId:'small-2011-basic-v1'}, 201);
  const partyId = await createParty(web, id, 'C-01');
  const sale = await recordSale(web, database, source, id, partyId, amount);
  return {id, partyIds:[partyId], assignedParty:partyId, sales:[sale], amount};
}

function queries({partyIds, sales, amount}) {
  const parties = partyIds.length;
  return [
    {name:names[0], action:'entities', args:{kind:'party'}, projection:{entityCount:parties, projectCount:0,
      departmentCount:0, partyCount:parties, activeCount:parties, inactiveCount:0}},
    {name:names[1], action:'entries', args:{period}, projection:{entryCount:2 * sales.length, debit:amount, credit:amount}},
    {name:names[2], action:'ledger', args:{period, code:'1122', groupBy:['party']},
      projection:{period, groupCount:1, opening:0, debit:amount, credit:0, closing:amount, debitBalance:amount, creditBalance:0}},
    {name:names[3], action:'party', args:{entryId:sales[0].debitId}, projection:{entryId:sales[0].debitId,
      status:'confirmed', unique:true, unassigned:0, inactiveCount:0, partyActive:true}},
  ];
}

function checkWorkpapers(raw, state) {
  const [entities, entries, ledger, party] = raw;
  for (const value of raw) assert.equal(value.accountSetId, state.id);
  assert.deepEqual(entities.items.map(e => [e.id,e.account_set_id,e.kind,e.active]),
    state.partyIds.map(id => [id,state.id,'party',1]));
  assert.ok(entities.items.every(e => e.name.startsWith(privateName)));
  assert.deepEqual(entries.items.map(e => [e.voucherId,e.entryId,e.lineNo,e.period,e.status,e.code,e.debit,e.credit]),
    state.sales.flatMap(s => [[s.voucherId,s.debitId,1,period,'posted','1122',s.amount,0],
      [s.voucherId,s.creditId,2,period,'posted','5001',0,s.amount]]));
  assert.equal(ledger.groups.length, 1);
  assert.deepEqual([ledger.period,ledger.groups[0].code,ledger.groups[0].partyId,ledger.totals.closing],
    [period,'1122',state.assignedParty,state.amount]);
  assert.deepEqual(ledger.groups[0].sources.map(s => [s.voucherId,s.entryId,s.lineNo,s.period,s.partyId,s.debit,s.credit]),
    state.sales.map(s => [s.voucherId,s.debitId,1,period,state.assignedParty,s.amount,0]));
  assert.deepEqual([party.entryId,party.status,party.partyId,party.allocations],
    [state.sales[0].debitId,'confirmed',state.assignedParty,[{projectId:null,departmentId:null,
      partyId:state.assignedParty,debitCents:Math.round(state.sales[0].amount * 100),creditCents:0}]]);
}

function prepare(cwd, backend, database, source, base, accountSetId, env) {
  const args = [join(WORKBENCH,'scripts/finance-host-config.mjs'), '--host','claude-code','--node',process.execPath,
    '--database',database,'--api-base',base,'--source-root',source,'--out',cwd];
  if (backend === 'builtin') args.push('--model-backend',backend);
  execFileSync(process.execPath,args,{env,windowsHide:true});
  execFileSync(process.execPath,[join(cwd,'start-business-session.mjs'),'--account-set-id',String(accountSetId),
    '--period',period,'--prepare-only'],{cwd,env,windowsHide:true});
  const config = JSON.parse(readFileSync(join(cwd,'.mcp.json'),'utf8')).mcpServers.finance;
  return {cwd,config,scope:JSON.parse(readFileSync(config.env.FINANCE_BUSINESS_SESSION,'utf8')).scope};
}

async function connect(site, env) {
  const client = new McpStdioClient(site.config.args[0], {cwd:site.cwd,env:{...env,...site.config.env}}).start();
  try {
    assert.equal((await client.initialize()).result.protocolVersion,'2025-06-18');
    const listed = (await client.rpc('tools/list')).result.tools.map(tool => tool.name);
    assert.ok(names.every(name => listed.includes(name)));
    return client;
  } catch (error) { await client.close(); throw error; }
}

async function checkHost(client, state) {
  const envelopes = [];
  for (const q of queries(state)) {
    const started = Date.now();
    const reply = await client.call(q.name, {accountSetId:state.id,...q.args});
    const ended = Date.now();
    assert.equal(reply.isError,false,reply.text);
    assert.deepEqual(reply.data,reply.structured);
    assert.equal(reply.text.includes(privateName),false);
    const e = reply.structured;
    assert.deepEqual([e.channel,e.operation,e.accountSetId,e.refPersistence,e.rawValuesIncluded,e.projection],
      ['model',q.name,state.id,'process_memory',false,q.projection]);
    assert.match(e.localRef,/^finref_/);
    const issued = Date.parse(e.refExpiresAt) - 15 * 60_000;
    assert.ok(issued >= started && issued <= ended);
    envelopes.push(e);
  }
  return envelopes;
}

const summary = ({localRef, refExpiresAt, ...envelope}) => envelope;
const receipt = e => ({ref:e.localRef,accountSetId:e.accountSetId,operation:e.operation});

async function checkLocalResults(site, database, base, state, page) {
  // 在门面调用所在进程核对原生底稿。工作台独立按业务参数取数。
  const saved = process.env.FINANCE_DATABASE_PATH;
  process.env.FINANCE_DATABASE_PATH = database;
  try {
    for (const [index,q] of queries(state).entries()) {
      const envelope = await callBuiltinFinanceQuery(q.name, {accountSetId:state.id,...q.args}, {
        expectedScope:site.scope, workspace:site.cwd, apiBase:base,
      });
      assert.equal(envelope.ok,true,JSON.stringify(envelope));
      assert.deepEqual(readLocalReference(receipt(envelope)).value,page[index]);
    }
  } finally {
    if (saved === undefined) delete process.env.FINANCE_DATABASE_PATH;
    else process.env.FINANCE_DATABASE_PATH = saved;
  }
}

async function checkRejected(client, name, args, code) {
  const reply = await client.call(name,args);
  assert.equal(reply.isError,true,reply.text);
  assert.equal(reply.structured.error?.code ?? reply.structured.error,code);
  assert.equal(reply.structured.projection,undefined);
  assert.equal(reply.structured.localRef,undefined);
  return reply.structured;
}

async function checkOtherSelections(client,a,b) {
  const replies = [];
  for (const q of queries(b)) {
    replies.push(await checkRejected(client,q.name,{accountSetId:b.id,...q.args},'finance_memory_session_conflict'));
  }
  for (const entryId of [b.sales[0].debitId,999999]) {
    replies.push(await checkRejected(client,'auxiliary_party',{accountSetId:a.id,entryId},'aux_entry_not_found'));
  }
  replies.push(await checkRejected(client,'auxiliary_entries',{accountSetId:a.id,period:'2026-02'},'finance_memory_session_conflict'));
  for (const [name,args,field] of [
    ['auxiliary_entities',{kind:'department'},'entityCount'],
    ['auxiliary_entries',{voucherId:b.sales[0].voucherId,period},'entryCount'],
    ['auxiliary_ledger',{period,code:'1001'},'closing'],
  ]) {
    const reply = await client.call(name,{accountSetId:a.id,...args});
    assert.equal(reply.isError,false,reply.text);
    assert.equal(reply.structured.projection[field],0);
    replies.push(summary(reply.structured));
  }
  return replies;
}

test('辅助查询在宿主和工作台各查同一账套，原收件入口保留已签发快照', async t => {
  const {root,env} = fixtureEnv('finance-builtin-aux-');
  t.after(() => rmSync(root,{recursive:true,force:true}));
  for (const key of Object.keys(env)) if (/^(FINANCE_|WORKBENCH_|NODE_OPTIONS$|HOST$|PORT$)/i.test(key)) env[key] = undefined;
  const dir = join(root,'data'), database = join(dir,'workbench.db'), source = join(root,'originals');
  mkdirSync(dir); mkdirSync(source);
  Object.assign(env,{HOST:'127.0.0.1',WORKBENCH_DATA_DIR:dir,FINANCE_DATABASE_PATH:database,FINANCE_SOURCE_ROOT:source});
  const trace = join(root,'host-requests.log'), observer = join(root,'host-requests.cjs');
  writeFileSync(trace,'');
  writeFileSync(observer, [
    "const {channel} = require('node:diagnostics_channel'), fs = require('node:fs');",
    "for (const event of ['undici:request:create','http.client.request.start'])",
    "  channel(event).subscribe(({request}) => fs.appendFileSync(process.env.AUX_HTTP_TRACE,request.path+'\\n'));",
  ].join('\n'));
  const hostEnv = {...env,AUX_HTTP_TRACE:trace,NODE_OPTIONS:'--require ' + JSON.stringify(observer.replaceAll('\\','/'))};
  const httpPaths = () => readFileSync(trace,'utf8').split(/\r?\n/).filter(Boolean);
  function install(db, out) {
    execFileSync(process.execPath,[join(WORKBENCH,'scripts/local-auxiliary.mjs'),'install','--db',db,'--out',join(root,out)],
      {env,windowsHide:true});
  }
  let web = await startWorkbench(root,env), client;
  const base = web.base, port = new URL(base).port;
  try {
    install(database,'before-aux');
    const a = await seed(web,database,source,'甲',607.23);
    const b = await seed(web,database,source,'乙',198.76);
    const legacy = prepare(join(root,'legacy'),'http',database,source,base,a.id,env);
    const builtin = prepare(join(root,'builtin'),'builtin',database,source,base,a.id,env);
    const before = fingerprint(database);
    const workpapers = async state => Promise.all(queries(state).map(q => readPage(web,state.id,q)));
    const originalPage = await workpapers(a);
    checkWorkpapers(originalPage,a);
    checkWorkpapers(await workpapers(b),b);

    client = await connect(legacy,hostEnv);
    const received = await checkHost(client,a);
    assert.deepEqual(httpPaths(),names.map(name => '/agent/model-tools/' + name));
    const otherSelections = await checkOtherSelections(client,a,b);
    const oldSnapshots = async () => Promise.all(received.map(async e =>
      (await submit(web,'/api/finance-output/read',receipt(e))).value));
    assert.deepEqual(await oldSnapshots(),originalPage);
    const oldSum = async () => (await submit(web,'/api/finance-output/compute',
      {...receipt(received[2]),op:'sum',path:'groups.[].closing'})).value;
    assert.equal(await oldSum(),607.23);
    for (const e of received) {
      const cross = await post(web,'/api/finance-output/read',{...receipt(e),accountSetId:b.id});
      assert.deepEqual([cross.status,cross.body.error],[400,'output_policy_ref_cross_account']);
    }
    await client.close(); client = undefined;
    writeFileSync(trace,'');

    client = await connect(builtin,hostEnv);
    const current = await checkHost(client,a);
    assert.deepEqual(httpPaths(),[]);
    assert.deepEqual(current.map(summary),received.map(summary));
    // 宿主自己的引用留在原进程。Web 不会接受相同编号的另一份临时回执。
    for (const e of current) {
      const cross = await post(web,'/api/finance-output/read',receipt(e));
      assert.deepEqual([cross.status,cross.body.error],[400,'output_policy_ref_unknown']);
    }
    await checkLocalResults(builtin,database,base,a,originalPage);
    assert.deepEqual(await checkOtherSelections(client,a,b),otherSelections);
    assert.equal(fingerprint(database),before);

    const newParty = await createParty(web,a.id,'C-02');
    await allocate(web,a.id,a.sales[0].debitId,newParty,a.amount);
    const sale = await recordSale(web,database,source,a.id,newParty,12.77);
    const updated = {...a,partyIds:[...a.partyIds,newParty],assignedParty:newParty,sales:[...a.sales,sale],amount:620};
    const after = fingerprint(database);
    assert.notEqual(after,before);
    const latestPage = await workpapers(updated);
    checkWorkpapers(latestPage,updated);
    await checkLocalResults(builtin,database,base,updated,latestPage);
    const afterUpdate = (await checkHost(client,updated)).map(summary);
    assert.deepEqual(await oldSnapshots(),originalPage);
    assert.equal(await oldSum(),607.23);
    assert.deepEqual(httpPaths(),[]);
    t.diagnostic(JSON.stringify({order:'web-first',receipts:received.length,oldSum:await oldSum(),
      currentPage:latestPage[2].totals.closing,currentHost:afterUpdate[2].projection.closing,
      entries:latestPage[1].items.map(({voucherId,entryId}) => [voucherId,entryId]),httpPaths:httpPaths()}));

    await client.close(); client = undefined;
    await web.close(); web = undefined;
    client = await connect(builtin,hostEnv);
    assert.deepEqual((await checkHost(client,updated)).map(summary),afterUpdate);
    web = await startWorkbench(builtin.cwd,env,port);
    assert.equal(web.base,base);
    assert.deepEqual(await workpapers(updated),latestPage);
    assert.deepEqual((await checkHost(client,updated)).map(summary),afterUpdate);
    assert.equal(fingerprint(database),after);

    await web.close(); web = undefined;
    const otherDir = join(root,'other'), otherDb = join(otherDir,'workbench.db');
    mkdirSync(otherDir);
    web = await startWorkbench(root,{...env,WORKBENCH_DATA_DIR:otherDir,FINANCE_DATABASE_PATH:otherDb},port);
    install(otherDb,'before-other');
    const other = await seed(web,otherDb,source,'丙',914.86);
    assert.equal(other.id,a.id);
    assert.equal(other.sales[0].debitId,a.sales[0].debitId);
    checkWorkpapers(await workpapers(other),other);
    const otherBefore = fingerprint(otherDb);
    const wrongDatabase = [];
    for (const q of queries(updated)) {
      const failure = await checkRejected(client,q.name,{accountSetId:a.id,...q.args},'finance_workbench_database_mismatch');
      wrongDatabase.push(failure.error);
    }
    assert.equal(fingerprint(otherDb),otherBefore);
    await web.close(); web = undefined;
    assert.deepEqual((await checkHost(client,updated)).map(summary),afterUpdate);
    assert.deepEqual(httpPaths(),[]);
    assert.equal(fingerprint(database),after);
    t.diagnostic(JSON.stringify({order:'host-first',accountSetId:a.id,otherAccountSetId:other.id,
      otherClosing:other.amount,wrongDatabase,httpPaths:httpPaths(),initialDatabase:before,
      updatedDatabase:after,finalDatabase:fingerprint(database),otherBefore,otherFinal:fingerprint(otherDb)}));
  } finally {
    if (client) await client.close();
    if (web) await web.close();
  }
});
