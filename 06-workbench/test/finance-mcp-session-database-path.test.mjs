import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { McpStdioClient } from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import { WORKBENCH, fixtureEnv, post, startServer } from './local-audit-http.test.mjs';

test('绑定的物理账库可用 Windows 大小写等价路径查账', async t => {
  const {root, env} = fixtureEnv('finance-session-path-');
  const reset = {};
  for (const key of Object.keys(env)) {
    if (/^(FINANCE_|WORKBENCH_|NODE_OPTIONS$|HOST$|PORT$)/i.test(key)) {
      delete env[key];
      reset[key] = undefined;
    }
  }
  const database = join(root, 'LedgerAlpha', 'workbench.db');
  const alternate = join(root, 'lEdGeRaLpHa', 'workbench.db');
  const workspace = join(root, 'host');
  const period = '2026-01';
  const opening = 174.38;
  const token = 'synthetic-session-path-token';
  const trace = join(root, 'model-requests.jsonl');
  const observer = join(root, 'observe-requests.cjs');
  writeFileSync(trace, '');
  writeFileSync(observer, `
    require('node:diagnostics_channel').channel('http.server.request.start').subscribe(({request}) => {
      if (!request.url.startsWith('/agent/model-tools/')) return;
      const tokenMatches = request.headers.authorization === 'Bearer ' + process.env.TEST_SESSION_TOKEN;
      require('node:fs').appendFileSync(process.env.TEST_SESSION_TRACE, JSON.stringify([request.url, tokenMatches]) + '\\n');
    });`);
  const requests = () => readFileSync(trace, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
  let web;
  t.after(async () => {
    try { await web?.close(); } finally { rmSync(root, {recursive:true, force:true}); }
  });
  web = await startServer({root, env:{...env, HOST:'127.0.0.1', WORKBENCH_DATA_DIR:dirname(database),
    FINANCE_DATABASE_PATH:database, TEST_SESSION_TOKEN:token, TEST_SESSION_TRACE:trace,
    NODE_OPTIONS:'--require ' + JSON.stringify(observer.replaceAll('\\', '/'))}});
  for (const name of ['甲', '乙']) {
    const result = await post(web, '/api/account-sets', {name:'合成企业' + name, start_period:period,
      enterprise:{enterpriseKey:'SYNTHETIC-SESSION-' + name}});
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.id, name === '甲' ? 1 : 2);
  }
  const savedBalance = await fetch(web.base + '/api/account-sets/1/opening-balances', {method:'PUT',
    headers:{'content-type':'application/json'}, body:JSON.stringify({items:[
      {code:'1002', debit:opening, credit:0}, {code:'3001', debit:0, credit:opening},
    ]})});
  assert.equal(savedBalance.status, 200, await savedBalance.text());

  const spellings = [database];
  const id = path => { const {dev, ino} = statSync(path, {bigint:true}); return [dev, ino]; };
  if (process.platform === 'win32' && existsSync(alternate)) {
    assert.equal(realpathSync.native(alternate), realpathSync.native(database));
    assert.deepEqual(id(alternate), id(database));
    spellings.push(alternate);
  }
  // 区分大小写时，让另一种拼写指向真实副本。两个文件保留相同的实例、企业和账套编号。
  const copy = existsSync(alternate) ? join(root, 'LedgerCopy', 'workbench.db') : alternate;
  mkdirSync(dirname(copy));
  const db = new DatabaseSync(database);
  try { db.prepare('VACUUM INTO ?').run(copy); } finally { db.close(); }
  assert.notDeepEqual(id(copy), id(database));

  execFileSync(process.execPath, [join(WORKBENCH, 'scripts/finance-host-config.mjs'), '--host', 'claude-code',
    '--node', process.execPath, '--database', database, '--api-base', web.base, '--model-backend', 'builtin',
    '--out', workspace], {env, windowsHide:true});
  const config = JSON.parse(readFileSync(join(workspace, '.mcp.json'), 'utf8')).mcpServers.finance;
  async function withHost(path, credential, inspect) {
    const client = new McpStdioClient(config.args[0], {cwd:workspace,
      env:{...reset, ...env, ...config.env, FINANCE_DATABASE_PATH:path, FINANCE_API_TOKEN:credential}}).start();
    try {
      const handshake = await client.initialize();
      assert.equal(handshake.result.protocolVersion, '2025-06-18');
      await inspect(client);
    } finally { await client.close(); }
  }
  for (const credential of ['', token]) {
    await withHost(spellings.at(-1), credential, async client => {
      const denied = await client.call('account_context', {});
      assert.equal(denied.structured.error, 'finance_memory_session_required', denied.text);
    });
  }
  execFileSync(process.execPath, [join(workspace, 'start-business-session.mjs'),
    '--account-set-id', '1', '--period', period, '--prepare-only'], {cwd:workspace, env, windowsHide:true});

  const queries = [
    ['account_context', {}],
    ['finance_context_resolve', {account_set_id:1}],
    ['ledger_query', {accountSetId:1, period, code:'1002'}],
    ['finance_query', {nodeId:'ledger.general', accountSetId:1, period, params:{code:'1002'}}],
  ];
  for (const [mode, credential] of [['内置', ''], ['带令牌', token]]) {
    for (const path of spellings) {
      await t.test(mode + (path === database ? '原路径' : '同文件不同大小写'), async () => {
        const before = requests().length;
        await withHost(path, credential, async client => {
          for (const [name, args] of queries) {
            const reply = await client.call(name, args);
            assert.equal(reply.isError, false, name + ' ' + reply.text);
            const view = reply.structured.projection;
            if (name === 'account_context') assert.deepEqual(view.accountSetIds, [1]);
            else if (name === 'finance_context_resolve') assert.equal(view.accountSetId, 1);
            else assert.equal(view.openingDebit, opening);
          }
          const denied = await client.call('ledger_query', {accountSetId:2, period, code:'1002'});
          assert.equal(denied.structured.error, 'finance_memory_session_conflict', denied.text);
          assert.equal(denied.structured.projection, undefined);
          assert.equal(denied.structured.localRef, undefined);
        });
        assert.deepEqual(requests().slice(before), credential ? queries.map(([name]) => ['/agent/model-tools/' + name, true]) : []);
      });
    }
    await t.test(mode + '拒绝同账套编号的其他物理文件', async () => {
      const before = requests().length;
      await assert.rejects(withHost(copy, credential, () => assert.fail('错库进程不应启动')), /host_business_binding_mismatch/);
      assert.equal(requests().length, before);
    });
  }
});
