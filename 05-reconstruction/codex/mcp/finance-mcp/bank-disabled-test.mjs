import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {createContext, writeBundle} from '../../hosts/shared/config.mjs';
import {buildConfig} from '../../hosts/claude-code/adapter.mjs';
import {BANK_TOOLS} from '../../../../06-workbench/server/bank-local-drafts.mjs';
import {post, startServer} from '../../../../06-workbench/test/local-audit-http.test.mjs';
import {DIRECT_TOOL_NAMES} from './direct-tools.mjs';
import {MODEL_PLAIN_TOOL_NAMES} from './tools.mjs';
import {McpStdioClient} from './mcp-stdio-client.mjs';

test('已绑定宿主停用全部银行 MCP 工具，工作台仍可消费原草稿', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bank-host-disabled-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const data = join(root, 'data'), source = join(root, 'originals');
  mkdirSync(data);
  mkdirSync(source);
  const inherited = Object.fromEntries(Object.entries(process.env).map(([key,value]) =>
    [key,/^(?:FINANCE_|WORKBENCH_|STEP0_|NODE_OPTIONS$|HOST$|PORT$)/i.test(key) ? undefined : value]));
  const env = {...inherited, TEMP:root, TMP:root, TMPDIR:root, HOST:'127.0.0.1', PORT:'0',
    WORKBENCH_DATA_DIR:data, FINANCE_DATABASE_PATH:join(data,'workbench.db'), FINANCE_SOURCE_ROOT:source,
    FINANCE_AUDIT_DIR:join(root,'calls')};
  const web = await startServer({root,env});
  const db = new DatabaseSync(env.FINANCE_DATABASE_PATH, {readOnly:true});
  try {
    const book = await post(web, '/api/account-sets', {
      name:'合成银行工具停用', enterprise:{enterpriseKey:'SYNTH-BANK-DISABLED'}, start_period:'2026-01',
    });
    assert.equal(book.status, 201);
    const accountSetId = book.body.id;
    const base = '/api/account-sets/' + accountSetId;
    const draft = await post(web, base + '/bank-drafts', {
      tool:'bank_account_register', confirm:true,
      payload:{bankAccountId:'SYNTH-01', sourceId:'TEST', glAccountCode:'1002', currency:'CNY'},
    });
    assert.equal(draft.status, 200);
    const args = {accountSetId, draftRef:draft.body.draftRef, operationId:draft.body.operationId};
    const registered = () => db.prepare('SELECT COUNT(*) AS n FROM bank_accounts WHERE account_set_id = ?').get(accountSetId).n;

    // 在宿主进程记录实际 HTTP 路径。测试准备及工作台自己的请求另行发起。
    const trace = join(root, 'http.log'), observer = join(root, 'observe.mjs');
    writeFileSync(observer, `import {channel} from 'node:diagnostics_channel';
      import {appendFileSync} from 'node:fs';
      for (const name of ['undici:request:create','http.client.request.start'])
        channel(name).subscribe(({request}) => appendFileSync(process.env.BANK_TEST_TRACE, request.path + '\\n'));`);
    assert.equal(BANK_TOOLS.length, 15);
    const active = new Set([...MODEL_PLAIN_TOOL_NAMES, ...DIRECT_TOOL_NAMES, 'skills_list', 'skills_read']);
    for (const name of [...BANK_TOOLS, 'update_plan']) active.delete(name);
    assert.equal(registered(), 0);
    for (const [label, modelBackend, token] of [
      ['内置', 'builtin'], ['旧配置', undefined], ['自定义', 'http'], ['带令牌', 'builtin', 'synthetic-token'],
    ]) {
      const workspace = join(root, label);
      const ctx = createContext({nodePath:process.execPath, apiBase:web.base, modelBackend, databasePath:env.FINANCE_DATABASE_PATH,
        sourceRoot:source, outputDir:workspace});
      if (token) ctx.mcpEnv.FINANCE_API_TOKEN = token;
      writeBundle(ctx, buildConfig(ctx));
      execFileSync(process.execPath, [join(workspace, 'start-business-session.mjs'),
        '--account-set-id', String(accountSetId), '--period', '2026-01', '--prepare-only'], {cwd:workspace, env, windowsHide:true});
      const configuration = JSON.parse(readFileSync(join(workspace, '.mcp.json'), 'utf8')).mcpServers.finance;
      const discovery = modelBackend === undefined ? 'default' : 'canonical';
      const endpoint = new McpStdioClient(configuration.args[0], {cwd:workspace, env:{
        ...env, ...configuration.env, FINANCE_QUERY_DISCOVERY:discovery,
        NODE_OPTIONS:'--import=' + pathToFileURL(observer).href, BANK_TEST_TRACE:trace,
      }}).start();
      try {
        const handshake = await endpoint.initialize();
        assert.match(handshake.result.instructions, /bank_\* 是工作台操作/);
        assert.match(handshake.result.instructions, /draftRef 由签发草稿的工作台消费/);
        const listed = (await endpoint.rpc('tools/list')).result.tools.map(tool => tool.name);
        const expected = [...active].filter(name => discovery !== 'canonical' || name !== 'ledger_query');
        assert.deepEqual(listed.sort(), expected.sort(), label);
        writeFileSync(trace, '');
        const catalog = await endpoint.call('finance_query_catalog');
        assert.equal(catalog.isError, false, label);
        assert.equal(readFileSync(trace, 'utf8'), modelBackend === 'builtin' && !token ? '' : '/agent/model-tools/finance_query_catalog\n', label);
        writeFileSync(trace, '');
        for (const name of BANK_TOOLS) {
          const reply = (await endpoint.rpc('tools/call', {name, arguments:args})).result;
          assert.equal(reply.isError, true, name);
          assert.equal(reply.structuredContent.error, 'tool_not_available', name);
          assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
          assert.ok(reply._meta?.financeCall?.callId, name);
        }
        assert.equal(readFileSync(trace, 'utf8'), '', label);
        assert.equal(registered(), 0);
      } finally {
        await endpoint.close();
      }
    }
    const result = await post(web, base + '/bank/account-register', {draftRef:args.draftRef}, args.operationId);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(registered(), 1);
  } finally {
    db.close();
    await web.close();
  }
});
