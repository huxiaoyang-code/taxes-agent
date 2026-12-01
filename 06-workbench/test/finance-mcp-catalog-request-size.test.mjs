import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createContext, writeBundle} from '../../05-reconstruction/codex/hosts/shared/config.mjs';
import {buildConfig} from '../../05-reconstruction/codex/hosts/dsh/adapter.mjs';
import {McpStdioClient} from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';

test('内置目录按旧入口序列化长度验收请求并留存实际操作号', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'finance-catalog-size-'));
  let client;
  try {
    const context = createContext({nodePath:process.execPath, apiBase:'http://127.0.0.1:1',
      modelBackend:'builtin', databasePath:join(dir, 'workbench.db'),
      outputDir:join(dir, 'host'), auditDir:join(dir, 'audit')});
    writeBundle(context, buildConfig(context));
    const env = {};
    for (const key of Object.keys(process.env)) {
      if (/^(FINANCE_|WORKBENCH_|STEP0_|NODE_OPTIONS$)/i.test(key)) env[key] = '';
    }
    client = new McpStdioClient(context.serverPath, {cwd:dir, timeoutMs:30_000,
      env:{...env, WORKBENCH_DATA_DIR:dir, ...context.mcpEnv}}).start();
    await client.initialize();

    for (const size of [4_999_999, 5_000_000, 5_000_001]) {
      const args = {operationId:'catalog-' + size, note:'目录'};
      // 中文使字节数与码元数不同，制表符的 JSON 转义使模型参数仍在原有预算内。
      const remaining = size - JSON.stringify(args).length;
      args.note += '\t'.repeat(Math.floor(remaining / 2)) + 'x'.repeat(remaining % 2);
      assert.equal(JSON.stringify(args).length, size);
      const {result} = await client.rpc('tools/call', {name:'finance_query_catalog', arguments:args});
      const {_meta, ...reply} = result;
      const receipt = JSON.parse(readFileSync(join(context.auditDir, _meta.financeCall.callId, 'end.json')));
      assert.equal(receipt.nativeOperationId, args.operationId);
      if (size <= 5_000_000) {
        assert.ok(!reply.isError);
        assert.equal(reply.structuredContent.catalog.available.length, 11);
      } else {
        const error = {error:'backend_http_error', messageKey:'backend_http_error', retriable:false, outcome:'unknown'};
        assert.deepEqual(reply, {content:[{type:'text', text:JSON.stringify(error, null, 2)}],
          structuredContent:error, isError:true});
      }
    }
    assert.equal(existsSync(context.databasePath), false);
  } finally {
    await client?.close();
    rmSync(dir, {recursive:true, force:true});
  }
});
