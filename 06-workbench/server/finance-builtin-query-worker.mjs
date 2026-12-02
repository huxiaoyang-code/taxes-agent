// 一个宿主查询占用一个只读快照。原有会计模块在本线程复用这条连接，结束即关闭。
import { parentPort, workerData } from 'node:worker_threads';
import { withBuiltinReadDatabase } from './finance-builtin-context.mjs';
import { withWorkbenchDatabase } from './workbench-database-handle.mjs';
import { safeErrorProjection } from './finance-output-policy.mjs';
import { isBuiltinLedgerQuery } from './query-view-contract.mjs';
import { getBatch } from './import-storage.mjs';
import { withRequestMetadata } from './local-audit-coordinator.mjs';

const {name, args, options, operationId} = workerData;
try {
  if (!isBuiltinLedgerQuery(name)) throw Error('model_tool_unknown');
  const reply = await withBuiltinReadDatabase(args, options, async db => {
    const scope = options.expectedScope;
    if (name === 'book_import_batch' && scope) {
      const batch = getBatch(db, (args.batchId ?? args.batch_id).trim());
      if (batch && (batch.account_set_id !== scope.accountSetId || batch.enterprise_key !== scope.enterpriseKey)) {
        return {domainError:'model_scope_mismatch'};
      }
    }
    const {callAgentTool} = await withWorkbenchDatabase(process.env.FINANCE_DATABASE_PATH, db,
      () => import('./agent-tools-raw.mjs'), {readSnapshot:true});
    try {
      const value = await withRequestMetadata({actor:'mcp', operationId, explicit:true}, () => callAgentTool(name, args));
      return {value};
    } catch (error) {
      return {domainError:safeErrorProjection(error).error.code};
    }
  });
  parentPort.postMessage(reply);
} catch (error) {
  // 只传固定账库状态，路径与 SQLite 错误留在本机。
  const code = typeof error.code === 'string' && /^(finance_target_|finance_workbench_|finance_method_backend_)/.test(error.code)
    ? error.code : 'finance_target_unavailable';
  parentPort.postMessage({databaseError:code});
}
