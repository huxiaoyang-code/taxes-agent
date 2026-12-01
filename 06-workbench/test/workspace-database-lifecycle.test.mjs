import assert from 'node:assert/strict';
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {McpStdioClient} from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import {writePrebookFixture} from './helpers/prebook-fixture.mjs';
import {syntheticVoucherEvidence} from './helpers/synthetic-posting-evidence.mjs';
import {WORKBENCH, post} from './local-audit-http.test.mjs';

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FINANCE_|WORKBENCH_|HOST$|PORT$|NODE_OPTIONS$)/i.test(key)));
// stdio 客户端合并父进程环境；显式移除与这次合成现场无关的工作区设置。
const stdioEnv = Object.fromEntries(Object.keys(process.env).filter(key => !(key in cleanEnv)).map(key => [key, undefined]));
const createDatabase = ['--create-database'];
const databaseError = /database|账库|数据库|binding_mismatch|session_(?:conflict|invalid)|scope_mismatch/i;

async function workspace(t, name) {
  const root = mkdtempSync(join(tmpdir(), 'ledger-lifecycle-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const source = join(root, '原件');
  mkdirSync(source);
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const base = 'http://127.0.0.1:' + probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const cwd = join(root, name);
  const file = join(root, '账库', 'workbench.db');
  const env = {...cleanEnv, TEMP:root, TMP:root, TMPDIR:root, FINANCE_SOURCE_ROOT:source};
  execFileSync(process.execPath, [join(WORKBENCH, 'scripts/finance-host-config.mjs'), '--host','claude-code',
    '--node',process.execPath, '--model-backend','builtin', '--api-base',base, '--source-root',source,
    '--database',file, '--out',cwd], {cwd:root, env, windowsHide:true});
  const config = JSON.parse(readFileSync(join(cwd,'.mcp.json'))).mcpServers.finance;
  return {root, source, cwd, env, file, base, config, session:config.env.FINANCE_BUSINESS_SESSION};
}

// 预期拒绝的旧实现也可能实际启动，观测到真实 URL 就终止自己启动的进程。
async function runWeb(site, {args = [], legacy = false, ready} = {}) {
  const stop = 'data:text/javascript,' + encodeURIComponent('process.once("message",()=>process.emit("SIGTERM"))');
  const env = legacy ? {...site.env, WORKBENCH_DATA_DIR:dirname(site.file), HOST:'127.0.0.1', PORT:new URL(site.base).port} : site.env;
  const child = spawn(process.execPath, ['--import', stop, join(WORKBENCH,'server/server.mjs'), ...args], {
    cwd:legacy ? site.root : site.cwd, env, stdio:['ignore','pipe','pipe','ipc'], windowsHide:true,
  });
  const closed = once(child, 'close');
  let stdout = '', stderr = '';
  child.stderr.setEncoding('utf8').on('data', bytes => { stderr += bytes; });
  child.stdout.setEncoding('utf8');
  try {
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('工作台启动超时 ' + stderr)), 15000);
      closed.then(() => { clearTimeout(timer); resolve(null); }, reject);
      child.stdout.on('data', bytes => {
        stdout += bytes;
        const address = stdout.match(/^记账\+报表工作台:\s+(http:\/\/\S+)\/$/m);
        if (address) { clearTimeout(timer); resolve(address[1]); }
      });
    });
    if (ready) {
      assert.equal(base, site.base, stderr);
      await ready({base});
    } else {
      assert.equal(base, null, '应在提供网页之前拒绝启动：' + stdout);
      assert.equal((await closed)[0], 1, stderr);
      assert.match(stderr, databaseError);
    }
  } finally {
    if (child.connected) child.send('stop');
    const timer = setTimeout(() => child.kill(), 5000);
    try { await closed; } finally { clearTimeout(timer); }
  }
}

function bind(site, period) {
  const result = spawnSync(process.execPath, [join(site.cwd,'start-business-session.mjs'),
    '--account-set-id','1','--period',period,'--prepare-only'], {cwd:site.cwd, env:site.env, windowsHide:true, encoding:'utf8', timeout:15000});
  assert.ifError(result.error);
  return result;
}

function startHost(site, extra = {}) {
  return new McpStdioClient(site.config.args[0], {cwd:site.cwd,
    env:{...stdioEnv, ...site.env, ...site.config.env, ...extra}}).start();
}

async function tool(site, name, args, extra = {}) {
  const client = startHost(site, extra);
  try {
    // 某些已有绑定在 stdio 初始化时便会给出拒绝回执。
    try { await client.initialize(); } catch (error) { return {isError:true, text:error.message}; }
    return await client.call(name, args);
  } finally { await client.close(); }
}

async function checkContext(site, period) {
  const reply = await tool(site, 'account_context', {accountSetId:1});
  assert.equal(reply.isError, false, reply.text);
  assert.equal(reply.structured.projection.startPeriod, period);
}

function rejected(reply) {
  assert.equal(reply.isError, true, reply.text);
  assert.match(reply.text, databaseError);
}

async function createSet(web, key, period) {
  const response = await post(web, '/api/account-sets', {name:key, start_period:period, enterprise:{enterpriseKey:key}});
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal(response.body.id, 1);
}

function voucher(site, period) {
  return syntheticVoucherEvidence({accountSetId:1, period, voucher_date:period+'-15', status:'posted', summary:'收到合成客户款项',
    operationId:randomUUID(), entries:[{code:'100201',debit:320}, {code:'112201',credit:320}]}, site.source);
}

function moveLedger(from, to) {
  mkdirSync(dirname(to), {recursive:true});
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    assert.equal(existsSync(to + suffix), false);
    if (existsSync(from + suffix)) renameSync(from + suffix, to + suffix);
  }
}

function ledger(file) {
  const db = new DatabaseSync(file, {readOnly:true});
  try {
    const {instance_id} = db.prepare('SELECT instance_id FROM audit_database_instances WHERE is_active=1').get();
    return {instance:instance_id, sets:db.prepare('SELECT id,name FROM account_sets ORDER BY id').all(),
      periods:db.prepare('SELECT account_set_id,period,status FROM periods ORDER BY account_set_id,period').all(),
      vouchers:db.prepare('SELECT id,status FROM vouchers ORDER BY id').all(),
      entries:db.prepare('SELECT code,debit,credit FROM voucher_entries ORDER BY voucher_id,line_no').all(),
      operations:db.prepare('SELECT operation_id,state FROM audit_operations ORDER BY operation_id').all()};
  } finally { db.close(); }
}

test('新工作区只有显式建库才能开始做账，账前核对可先处理原件', async t => {
  const site = await workspace(t,'新账');
  const period = '2026-01';
  assert.equal(existsSync(site.file), false);
  assert.equal(existsSync(site.session), false);
  const fixture = writePrebookFixture(site.source, undefined, '未建账', site.config.env.FINANCE_AUDIT_DIR);
  const prebook = await tool(site,'finance_prebook_review',{inputPath:fixture.inputPath});
  assert.equal(prebook.isError, false, prebook.text);
  assert.equal(prebook.data.tax.amounts.due, 1200);

  await runWeb(site);
  assert.equal(bind(site,period).status, 1);
  rejected(await tool(site,'account_context',{accountSetId:1}));
  const attempted = await tool(site,'voucher_create',voucher(site,period));
  assert.equal(attempted.isError, true, attempted.text);
  assert.equal(existsSync(site.file), false);
  assert.equal(existsSync(site.session), false);

  await runWeb(site,{args:createDatabase, ready:async web => {
    await createSet(web, '合成首次建账企业', period);
    for (const [code,name] of [['100201','银行'], ['112201','客户']]) {
      const response = await post(web,'/api/account-sets/1/accounts',{code,name,category:'资产',direction:'debit'});
      assert.equal(response.status, 201);
    }
    const result = bind(site,period);
    assert.equal(result.status, 0, result.stderr);
    const posted = await tool(site,'voucher_create',voucher(site,period));
    assert.equal(posted.isError, false, posted.text);
  }});
  const expected = ledger(site.file);
  assert.deepEqual(expected.vouchers.map(v => v.status), ['posted']);
  assert.deepEqual(expected.entries.map(r => [r.code,r.debit,r.credit]), [['100201',320,0],['112201',0,320]]);
  const binding = readFileSync(site.session);
  await runWeb(site,{args:createDatabase});
  assert.deepEqual(ledger(site.file),expected);

  const saved = join(site.root,'暂存','workbench.db');
  moveLedger(site.file,saved);
  for (const args of [[], createDatabase]) {
    await runWeb(site,{args});
    assert.equal(existsSync(site.file), false);
  }
  rejected(await tool(site,'finance_context_resolve',{accountSetId:1}));
  assert.equal((await tool(site,'voucher_create',voucher(site,period))).isError,true);
  assert.deepEqual(readFileSync(site.session),binding);
  assert.equal(existsSync(site.file), false);
  assert.deepEqual(ledger(saved),expected);

  moveLedger(saved,site.file);
  await checkContext(site,period);
  await runWeb(site,{ready:async web => {
    const res = await fetch(web.base + '/api/account-sets/1/vouchers?period=' + period);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).map(v => [v.id,v.status]), [[1,'posted']]);
  }});
  assert.deepEqual(ledger(site.file),expected);
  assert.deepEqual(readFileSync(site.session),binding);
});

test('未绑账的首次宿主查询与先行绑定均记住现库，恢复原文件后 Web 和宿主接续', async t => {
  const a = await workspace(t,'工作区甲'), b = await workspace(t,'工作区乙');
  for (const [site,period,key] of [[a,'2026-01','合成企业甲'], [b,'2026-03','合成企业乙']]) {
    // 老发行手工入口先在独立目录建库，工作区从尚未登记的现库开始。
    await runWeb(site,{legacy:true,ready:web => createSet(web,key,period)});
  }
  const originalA = ledger(a.file), originalB = ledger(b.file);
  assert.notEqual(originalA.instance,originalB.instance);
  assert.equal(originalA.sets[0].id,originalB.sets[0].id);
  assert.notEqual(originalA.sets[0].name,originalB.sets[0].name);
  await runWeb(a,{args:createDatabase});
  assert.deepEqual(ledger(a.file),originalA);
  await checkContext(a,'2026-01');
  assert.equal(existsSync(a.session),false);
  const bound = bind(b,'2026-03');
  assert.equal(bound.status,0,bound.stderr);

  const saved = join(a.root,'暂存','workbench.db');
  moveLedger(a.file,saved);
  for (const args of [[],createDatabase]) {
    await runWeb(a,{args});
    assert.equal(existsSync(a.file),false);
  }
  rejected(await tool(a,'account_context',{accountSetId:1}));
  assert.equal(existsSync(a.file),false);

  moveLedger(b.file,a.file);
  await runWeb(a);
  rejected(await tool(a,'finance_context_resolve',{accountSetId:1}));
  assert.equal(bind(a,'2026-03').status,1);
  assert.equal(existsSync(a.session),false);
  assert.deepEqual(ledger(a.file),originalB);
  // 乙的工作区已先绑账。即使未由 Web 启动过，同号的甲库也不能被接续。
  moveLedger(saved,b.file);
  await runWeb(b);
  rejected(await tool(b,'account_context',{accountSetId:1}));
  assert.deepEqual(ledger(b.file),originalA);

  moveLedger(b.file,saved);
  moveLedger(a.file,b.file);
  moveLedger(saved,a.file);
  for (const [site,period,expected] of [[a,'2026-01',originalA],[b,'2026-03',originalB]]) {
    await runWeb(site,{ready:async web => {
      const res = await fetch(web.base+'/api/account-sets/1');
      assert.equal(res.status,200);
      assert.equal((await res.json()).name,expected.sets[0].name);
      await checkContext(site,period);
    }});
  }
  const boundA = bind(a,'2026-01');
  assert.equal(boundA.status,0,boundA.stderr);
  await runWeb(a,{ready:() => runWeb(b,{ready:async () => {
    for (const path of [b.session,'']) {
      const extra = {FINANCE_BUSINESS_SESSION:path};
      rejected(await tool(a,'account_context',{accountSetId:1},extra));
      rejected(await tool(a,'period_set_status',{accountSetId:1,period:'2026-01',status:'closed'},extra));
    }
  }})});
  assert.deepEqual(ledger(a.file),originalA);
  assert.deepEqual(ledger(b.file),originalB);
});

test('同一新工作区的两个宿主并发首次读库，只留一份完整绑定并能在恢复原件后接续', async t => {
  const site = await workspace(t,'并发读库');
  const period = '2026-04';
  await runWeb(site,{legacy:true,ready:web => createSet(web,'合成并发企业',period)});
  const expected = ledger(site.file);
  const meta = join(site.cwd,'.finance');
  const directory = join(meta,'database-binding');
  const identity = join(directory,'identity.json');
  const before = readdirSync(meta).sort();
  assert.equal(existsSync(directory),false);
  const left = startHost(site), right = startHost(site);
  try {
    await Promise.all([left.initialize(),right.initialize()]);
    const reads = () => [
      left.call('account_context',{accountSetId:1}),
      right.call('finance_context_resolve',{accountSetId:1}),
    ];
    function confirm(reply) {
      assert.equal(reply.isError,false,reply.text);
      assert.equal(reply.structured.projection.startPeriod,period);
    }
    const observed = await Promise.all(reads().map(async result => {
      confirm(await result);
      return {inode:statSync(identity,{bigint:true}).ino, record:readFileSync(identity)};
    }));
    assert.deepEqual(observed[0],observed[1]);
    assert.deepEqual(readdirSync(meta).sort(), [...before,'database-binding'].sort());
    assert.deepEqual(readdirSync(directory),['identity.json']);
    const {record,inode} = observed[0];
    assert.equal(JSON.parse(record).instanceId,expected.instance);
    const saved = join(site.root,'离线留存','workbench.db');
    moveLedger(site.file,saved);
    for (const reply of await Promise.all(reads())) rejected(reply);
    assert.equal(existsSync(site.file),false);
    moveLedger(saved,site.file);
    for (const reply of await Promise.all(reads())) confirm(reply);
    assert.deepEqual(readFileSync(identity),record);
    assert.equal(statSync(identity,{bigint:true}).ino,inode);
    assert.deepEqual(readdirSync(meta).sort(), [...before,'database-binding'].sort());
    assert.deepEqual(ledger(site.file),expected);
  } finally {
    await Promise.all([left.close(),right.close()]);
  }
});
