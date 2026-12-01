import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {McpStdioClient} from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import {syntheticVoucherEvidence} from './helpers/synthetic-posting-evidence.mjs';
import {WORKBENCH, post, startServer} from './local-audit-http.test.mjs';

function readLedger(database, accountSetId) {
  const db = new DatabaseSync(database, {readOnly:true});
  try {
    const vouchers = db.prepare('SELECT id, status FROM vouchers WHERE account_set_id=? ORDER BY id').all(accountSetId);
    const entries = db.prepare(`SELECT v.id AS voucherId, e.code, e.debit, e.credit FROM vouchers v
      JOIN voucher_entries e ON e.voucher_id=v.id WHERE v.account_set_id=? ORDER BY v.id,e.line_no`).all(accountSetId);
    const operations = db.prepare('SELECT operation_id,action,state FROM audit_operations ORDER BY operation_id').all();
    const events = db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n;
    const plain = rows => rows.map(row => ({...row}));
    return {vouchers:plain(vouchers), entries:plain(entries), operations:plain(operations), events};
  } finally { db.close(); }
}

async function verifyRestart(workspace, env, base, accountSetId, expected) {
  // IPC 触发服务自身的正常退出，包括 Windows 上的端口释放和退出回调。
  const stop = 'process.on("message", m => { if (m === "stop") process.emit("SIGTERM"); })';
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(stop),
    join(WORKBENCH, 'server/server.mjs')], {cwd:workspace, env, windowsHide:true, stdio:['ignore','pipe','pipe','ipc']});
  const closed = once(child, 'close');
  let stdout = '', stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('工作台启动超时 ' + stderr)), 15000);
      closed.then(() => { clearTimeout(timer); reject(Error(stderr || stdout)); }, reject);
      child.stdout.on('data', chunk => {
        stdout += chunk;
        if (stdout.includes(base + '/')) { clearTimeout(timer); resolve(); }
      });
    });
    const get = async path => {
      const res = await fetch(base + '/api/account-sets/' + accountSetId + '/vouchers' + path);
      assert.equal(res.status, 200);
      return res.json();
    };
    const list = await get('?period=2026-02');
    assert.deepEqual(list.map(({id,status}) => ({id,status})), expected.vouchers);
    const detail = await get('/' + list[0].id);
    assert.deepEqual(detail.entries.map(({code,debit,credit}) => ({voucherId:detail.id,code,debit,credit})),
      expected.entries);
  } finally {
    if (child.connected) child.send('stop');
    const timer = setTimeout(() => child.kill(), 5000);
    try { assert.deepEqual(await closed, [0, null], stderr); } finally { clearTimeout(timer); }
  }
}

test('宿主离线更正已入账凭证，同号重试和两次工作台启动均不重复记账', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'finance-offline-correction-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const source = join(dir, 'originals'), audit = join(dir, 'audit'), data = join(dir, 'data');
  mkdirSync(source); mkdirSync(audit);
  const database = join(data, 'workbench.db'), workspace = join(dir, 'workspace');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FINANCE_|WORKBENCH_|PORT$|HOST$|NODE_OPTIONS$)/i.test(key)));
  const stagedEnv = {...env, HOST:'127.0.0.1', WORKBENCH_DATA_DIR:data, FINANCE_SOURCE_ROOT:source, FINANCE_AUDIT_DIR:audit};
  const statement = join(source, '合成银行明细.csv');
  const csv = '日期,对方户名,收入,支出,余额,上笔余额\n2026-02-03,合成客户甲,300,,2300,2000';
  writeFileSync(statement, csv);
  const web = await startServer({root:dir, env:stagedEnv});
  const bank = '100201', party = '112201', period = '2026-02';
  const entries = amount => [{code:bank, debit:amount}, {code:party, credit:amount}];
  let accountSetId, voucherId, config;
  async function host(run) {
    const clear = Object.fromEntries(Object.keys(process.env).filter(key => !(key in env)).map(key => [key,'']));
    const client = new McpStdioClient(config.args[0], {cwd:workspace, env:{...clear, WORKBENCH_DATA_DIR:data, ...config.env}}).start();
    try {
      await client.initialize();
      return await run(async (name,args) => {
        const result = await client.call(name,args);
        assert.equal(result.isError, false, result.text);
        return result.structured.projection ?? result.structured;
      });
    } finally { await client.close(); }
  }
  try {
    const set = await post(web, '/api/account-sets', {name:'合成更正账套', start_period:period, enterprise:{enterpriseKey:'SYN-CORRECTION'}});
    assert.equal(set.status, 201);
    accountSetId = set.body.id;
    for (const [code,name] of [[bank,'合成银行'], [party,'合成客户甲']]) {
      assert.equal((await post(web, '/api/account-sets/' + accountSetId + '/accounts',
        {code,name,category:'资产',direction:'debit'})).status, 201);
    }
    execFileSync(process.execPath, [join(WORKBENCH, 'scripts/finance-host-config.mjs'), '--host','claude-code',
      '--node',process.execPath,'--model-backend','builtin','--api-base',web.base,'--database',database,'--source-root',source,
      '--out',workspace,'--audit-dir',audit,'--voucher-corrections','delegated','--correction-original',statement], {env});
    execFileSync(process.execPath, [join(workspace, 'start-business-session.mjs'), '--account-set-id',String(accountSetId),
      '--period',period,'--prepare-only'], {cwd:workspace,env});
    config = JSON.parse(readFileSync(join(workspace, '.mcp.json'))).mcpServers.finance;
    const initial = syntheticVoucherEvidence({accountSetId,period,voucher_date:'2026-02-03',summary:'合成记账凭证',
      status:'posted',entries:entries(260),operationId:randomUUID()}, source);
    voucherId = (await host(call => call('voucher_create', initial))).voucherId;
  } finally { await web.close(); }

  const before = readLedger(database, accountSetId);
  const expectedEntries = amount => [{voucherId,code:bank,debit:amount,credit:0}, {voucherId,code:party,debit:0,credit:amount}];
  assert.deepEqual(before.entries, expectedEntries(260));
  const scope = {accountSetId,period,voucherId};
  const cell = (inputPointer,column) => ({inputPointer,parameterLabel:column,transform:'identity',
    sources:[{path:statement,row:2,column,headerRows:[1]}]});
  const correction = {...scope,action:'apply',operationId:randomUUID(),voucher_date:'2026-02-03',summary:'逐笔核实合成流水',
    entries:entries(300),businessEvidence:{businessLabel:'合成流水',method:'逐行核对日期及收款',
      mappings:[cell('/voucher_date','日期'),cell('/entries/0/debit','收入'),cell('/entries/1/credit','收入')]},
    proof:{kind:'bank_statement',path:statement,sha256:createHash('sha256').update(csv).digest('hex'),
      columns:{date:'日期',party:'对方户名',inflow:'收入',outflow:'支出',balance:'余额',priorBalance:'上笔余额'},
      lines:[{row:2,bankCode:bank,counterCode:party}]}};
  const receipt = await host(async call => {
    correction.expectedFingerprint = (await call('voucher_correct', {...scope,action:'inspect'})).fingerprint;
    return call('voucher_correct', correction);
  });
  const after = readLedger(database, accountSetId);
  assert.deepEqual(after.vouchers, [{id:voucherId,status:'posted'}]);
  assert.deepEqual(after.entries, expectedEntries(300));
  assert.equal(after.events, before.events + 1);
  const newOperations = after.operations.filter(row => row.operation_id === correction.operationId);
  assert.deepEqual(newOperations, [{operation_id:correction.operationId,action:'voucher.correct',state:'succeeded'}]);
  assert.deepEqual(after.operations.filter(row => row.operation_id !== correction.operationId), before.operations);
  assert.match(receipt.afterFingerprint, /^[a-f0-9]{64}$/);
  const replay = await host(call => call('voucher_correct', correction));
  assert.equal(replay.afterFingerprint, receipt.afterFingerprint);
  assert.deepEqual(readLedger(database, accountSetId), after);

  for (let pass = 0; pass < 2; pass++) {
    await verifyRestart(workspace, {...stagedEnv, FINANCE_WORKSPACE:workspace, PORT:new URL(web.base).port},
      web.base, accountSetId, after);
    assert.deepEqual(readLedger(database, accountSetId), after);
  }
});
