import assert from 'node:assert/strict';
import {once} from 'node:events';
import {existsSync, mkdtempSync, readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createContext, writeBundle} from '../../05-reconstruction/codex/hosts/shared/config.mjs';
import {buildConfig} from '../../05-reconstruction/codex/hosts/dsh/adapter.mjs';
import {McpStdioClient} from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';

test('内置目录由工作区和启动配置共同选择，自定义端点仍需鉴权', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'finance-builtin-catalog-'));
  const databasePath = join(dir, 'workbench.db');
  const requests = [];
  const endpoint = createServer((req, res) => {
    requests.push({path:req.url, auth:req.headers.authorization});
    res.writeHead(403, {'content-type':'application/json'}).end('{}');
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  try {
    const apiBase = 'http://127.0.0.1:' + endpoint.address().port;
    const env = {};
    for (const key of Object.keys(process.env)) {
      if (/^(FINANCE_|WORKBENCH_|STEP0_|NODE_OPTIONS$)/i.test(key)) env[key] = '';
    }
    const generate = (name, modelBackend) => {
      const context = createContext({nodePath:process.execPath, apiBase, modelBackend, databasePath,
        outputDir:join(dir, name), auditDir:join(dir, name, 'audit')});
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
    const builtin = generate('builtin', 'builtin');
    const result = await call(builtin);
    assert.ok(!result.isError);
    const envelope = JSON.parse(result.content[0].text);
    assert.equal(envelope.catalog.available.length, 11);
    assert.equal(envelope.localRef, null);
    const receipt = JSON.parse(readFileSync(join(builtin.auditDir, result._meta.financeCall.callId, 'end.json')));
    assert.equal(receipt.nativeOperationId, 'catalog-test-1');
    assert.equal(requests.length, 0);
    assert.equal(existsSync(databasePath), false);

    const old = generate('old');
    assert.equal((await call(old, {FINANCE_MODEL_BACKEND:'builtin'})).isError, true);
    assert.equal((await call(builtin, {FINANCE_API_TOKEN:'synthetic-token'})).isError, true);
    assert.equal((await call(builtin, {FINANCE_API_BASE:''})).isError, true);
    assert.deepEqual(requests, [
      {path:'/agent/model-tools/finance_query_catalog', auth:undefined},
      {path:'/agent/model-tools/finance_query_catalog', auth:'Bearer synthetic-token'},
    ]);
  } finally {
    const closed = once(endpoint, 'close');
    endpoint.close();
    endpoint.closeAllConnections();
    await closed;
  }
});
