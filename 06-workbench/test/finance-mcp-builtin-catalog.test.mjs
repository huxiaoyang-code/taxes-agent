import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createContext, writeBundle} from '../../05-reconstruction/codex/hosts/shared/config.mjs';
import {buildConfig} from '../../05-reconstruction/codex/hosts/dsh/adapter.mjs';
import {McpStdioClient} from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';

test('内置目录由工作区和启动配置共同选择，自定义端点仍需鉴权', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'finance-builtin-catalog-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const data = join(dir, 'Synthetic');
  mkdirSync(data);
  const databasePath = join(data, 'workbench.db');
  const acceptedToken = randomUUID(), rejectedToken = randomUUID();
  let backendEnvelope;
  const requests = [];
  const endpoint = createServer((req, res) => {
    const header = req.headers.authorization;
    const credential = header === undefined ? 'absent' : header === 'Bearer ' + acceptedToken ? 'accepted'
      : header === 'Bearer ' + rejectedToken ? 'rejected' : 'unexpected';
    requests.push({path:req.url, credential});
    const authorized = credential === 'accepted';
    res.writeHead(authorized ? 200 : 403, {'content-type':'application/json'}).end(JSON.stringify(authorized ? backendEnvelope : {}));
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  try {
    const apiBase = 'http://127.0.0.1:' + endpoint.address().port;
    const env = {};
    for (const key of Object.keys(process.env)) {
      if (/^(FINANCE_|WORKBENCH_|STEP0_|NODE_OPTIONS$)/i.test(key)) env[key] = '';
    }
    const generate = (name, modelBackend, storedToken, options = {}) => {
      const context = createContext({nodePath:process.execPath, apiBase, modelBackend, databasePath,
        outputDir:join(dir, name), auditDir:join(dir, name, 'audit'), ...options});
      if (storedToken) context.mcpEnv.FINANCE_API_TOKEN = storedToken;
      writeBundle(context, buildConfig(context));
      return context;
    };
    async function call(context, overrides = {}) {
      const client = new McpStdioClient(context.serverPath, {cwd:dir, env:{
        ...env, WORKBENCH_DATA_DIR:dir, ...context.mcpEnv, ...overrides,
      }}).start();
      try {
        await client.initialize();
        return (await client.rpc('tools/call', {
          name:'finance_query_catalog', arguments:{operationId:'catalog-test-1'},
        })).result;
      } finally {
        await client.close();
      }
    }
    const builtin = generate('Operator', 'builtin');
    const result = await call(builtin);
    assert.ok(!result.isError);
    const envelope = JSON.parse(result.content[0].text);
    assert.equal(envelope.catalog.available.length, 11);
    assert.equal(envelope.localRef, null);
    const receipt = JSON.parse(readFileSync(join(builtin.auditDir, result._meta.financeCall.callId, 'end.json')));
    assert.equal(receipt.nativeOperationId, 'catalog-test-1');
    assert.equal(requests.length, 0);
    assert.equal(existsSync(databasePath), false);

    async function check(context, overrides, credential) {
      const start = requests.length;
      const reply = await call(context, overrides);
      assert.deepEqual(requests.slice(start), credential === undefined ? [] : [
        {path:'/agent/model-tools/finance_query_catalog', credential},
      ]);
      if (credential === undefined || credential === 'accepted') {
        assert.ok(!reply.isError);
        assert.deepEqual(reply.structuredContent, envelope);
      } else {
        assert.equal(reply.isError, true);
        assert.equal(reply.structuredContent.error, 'backend_http_error');
      }
    }

    await t.test('令牌仅由实际宿主进程发往原端点', async () => {
      // HTTP 端点返回完整目录，宿主收到后才按发现设置筛成 11 项。
      backendEnvelope = (await call(builtin, {FINANCE_QUERY_DISCOVERY:'default'})).structuredContent;
      assert.equal(backendEnvelope.catalog.available.length, 12);
      assert.equal(requests.length, 0);
      const withToken = generate('protected', 'builtin', acceptedToken);
      await check(withToken, {FINANCE_API_TOKEN:''}, 'absent');
      await check(withToken, {FINANCE_API_TOKEN:rejectedToken}, 'rejected');
      await check(withToken, {FINANCE_API_TOKEN:acceptedToken}, 'accepted');
      await check(builtin, {FINANCE_API_TOKEN:acceptedToken}, 'accepted');
      await check(generate('custom', 'http'), {}, 'absent');
      await check(generate('old'), {FINANCE_MODEL_BACKEND:'builtin'}, 'absent');
      const start = requests.length;
      const empty = await call(builtin, {FINANCE_API_BASE:''});
      assert.equal(empty.structuredContent.error, 'backend_not_configured');
      assert.equal(requests.length, start);
    });

    await t.test('不同账库和不同会话路径保留旧路', async () => {
      const other = join(dir, 'Other');
      mkdirSync(other);
      await check(builtin, {FINANCE_DATABASE_PATH:join(other, 'workbench.db')}, 'absent');
      await check(builtin, {FINANCE_DATABASE_PATH:join(data, 'other.db')}, 'absent');
      await check(builtin, {FINANCE_BUSINESS_SESSION:join(builtin.outputDir, '.finance', 'other.json')}, 'absent');
      assert.equal(existsSync(databasePath), false);
    });

    const ledgerDir = join(dir, 'BoundData');
    mkdirSync(ledgerDir);
    const boundDatabase = join(ledgerDir, 'workbench.db');
    const seedScript = join(builtin.repoRoot, '06-workbench/test/helpers/refactor-baseline-case.mjs');
    const seedEnv = {...process.env, ...env, WORKBENCH_DATA_DIR:ledgerDir, FINANCE_DATABASE_PATH:boundDatabase, STEP0_FIXTURE_STAGE:'seed'};
    const {accountSetId} = JSON.parse(execFileSync(process.execPath, [seedScript, '--seed', builtin.repoRoot], {env:seedEnv}));
    function bind(workspace) {
      const entry = join(workspace.outputDir, 'start-business-session.mjs');
      const {scope} = JSON.parse(execFileSync(process.execPath, [entry, '--account-set-id', String(accountSetId),
        '--period', '2026-01', '--prepare-only'], {cwd:workspace.outputDir, env:{...process.env, ...env, ...workspace.mcpEnv}}));
      assert.equal(scope.accountSetId, accountSetId);
    }

    await t.test('迁移安装后，旧工作区在绑定前后均由原 HTTP 处理目录', async () => {
      // 从旧安装位置实际运行生成的绑定入口，再用当前安装的 MCP 接续同一工作区。
      const previousRoot = join(dir, 'previous-install');
      for (const file of ['05-reconstruction/codex/hosts/shared/business-session.mjs',
        '05-reconstruction/codex/hosts/shared/business-session-binding.mjs',
        '06-workbench/server/direct-finance-target.mjs', '06-workbench/server/local-restore-control.mjs',
        '06-workbench/server/quarter-workspace-config.mjs']) {
        const destination = join(previousRoot, file);
        mkdirSync(dirname(destination), {recursive:true});
        copyFileSync(join(builtin.repoRoot, file), destination);
      }
      const old = createContext({nodePath:process.execPath, apiBase, databasePath:boundDatabase, outputDir:join(dir, 'upgrade')});
      old.repoRoot = previousRoot;
      writeBundle(old, buildConfig(old));
      const processOnly = {FINANCE_MODEL_BACKEND:'builtin'};
      await check(old, processOnly, 'absent');
      await check(old, {...processOnly, FINANCE_API_TOKEN:acceptedToken}, 'accepted');
      bind(old);
      await check(old, processOnly, 'absent');
      await check(old, {...processOnly, FINANCE_API_TOKEN:acceptedToken}, 'accepted');
      const count = requests.length;
      const metadataPath = join(old.outputDir, '.finance/host.json');
      const metadata = JSON.parse(readFileSync(metadataPath));
      metadata.repoRoot = join(dir, 'other-install');
      writeFileSync(metadataPath, JSON.stringify(metadata));
      await assert.rejects(call(old, processOnly), /host_business_config_invalid|host_business_binding_mismatch/);
      assert.equal(requests.length, count);
    });

    await t.test('已绑定账库父目录的大小写不影响原端点鉴权', {skip:process.platform !== 'win32'}, async t => {
      const alias = join(dir, 'bOUNDdATA', 'workbench.db');
      if (!existsSync(alias) || realpathSync.native(alias) !== realpathSync.native(boundDatabase)) {
        t.skip('临时目录的两种拼写指向不同路径');
        return;
      }
      const bound = generate('bound-protected', 'builtin', acceptedToken, {databasePath:boundDatabase, auditDir:undefined});
      bind(bound);
      for (const [processToken, credential] of [['', 'absent'], [rejectedToken, 'rejected'], [acceptedToken, 'accepted']]) {
        await check(bound, {FINANCE_API_TOKEN:processToken, FINANCE_DATABASE_PATH:alias}, credential);
      }
      const count = requests.length;
      const otherDatabase = join(dir, 'CopiedLedger', 'workbench.db');
      mkdirSync(dirname(otherDatabase));
      copyFileSync(boundDatabase, otherDatabase);
      await assert.rejects(call(bound, {FINANCE_DATABASE_PATH:otherDatabase}), /host_business_binding_mismatch/);
      assert.equal(requests.length, count);
    });

    await t.test('Windows 已有目录的大小写别名在账库创建前后均可用', {skip:process.platform !== 'win32'}, async () => {
      const alternateData = join(dir, 'sYNTHETIC');
      const alternateWorkspace = join(dir, 'oPERATOR');
      // 同名但区分大小写的目录须继续按不同磁盘位置处理。
      const dataMatches = existsSync(alternateData) && realpathSync.native(alternateData) === realpathSync.native(data);
      const workspaceMatches = existsSync(alternateWorkspace) && realpathSync.native(alternateWorkspace) === realpathSync.native(builtin.outputDir);
      const databaseEnv = {FINANCE_DATABASE_PATH:join(alternateData, 'workbench.db')};
      await check(builtin, databaseEnv, dataMatches ? undefined : 'absent');
      await check(builtin, {FINANCE_BUSINESS_SESSION:join(alternateWorkspace, '.finance', 'business-session.json')}, workspaceMatches ? undefined : 'absent');
      assert.equal(existsSync(databasePath), false);
      const db = new DatabaseSync(databasePath);
      try { db.exec('CREATE TABLE sample (amount INTEGER)'); } finally { db.close(); }
      const bytes = readFileSync(databasePath);
      await check(builtin, databaseEnv, dataMatches ? undefined : 'absent');
      assert.deepEqual(readFileSync(databasePath), bytes);
    });

    await t.test('不同路径的目录联接保留旧路', {skip:process.platform !== 'win32'}, async t => {
      const alias = join(dir, 'linked');
      try {
        symlinkSync(data, alias, 'junction');
      } catch (error) {
        if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
        t.skip('当前进程无权创建临时目录联接');
        return;
      }
      assert.equal(realpathSync.native(alias), realpathSync.native(data));
      await check(builtin, {FINANCE_DATABASE_PATH:join(alias, 'workbench.db')}, 'absent');
    });
  } finally {
    const closed = once(endpoint, 'close');
    endpoint.close();
    endpoint.closeAllConnections();
    await closed;
  }
});
