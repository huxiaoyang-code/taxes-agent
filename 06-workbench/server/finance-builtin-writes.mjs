import { isAbsolute } from 'node:path';
import { annotateFinanceCall } from './finance-call-context.mjs';
import { callModelTool } from './finance-model-entry.mjs';
import { currentRequestMetadata, withRequestMetadata } from './local-audit-coordinator.mjs';
import { withRequestCommitFence } from './local-commit-fence.mjs';
import { openExistingWorkspaceDatabase, withWorkbenchDatabase } from './workbench-database-handle.mjs';
import { verifyWorkspaceDatabase } from './workspace-database-identity.mjs';
import { assertBuiltinImportScope, canRunBuiltinImport, withBuiltinImportScope } from './finance-builtin-imports.mjs';

const mismatch = () => Object.assign(new Error('finance_workbench_database_mismatch'), {code:'finance_workbench_database_mismatch'});

// 一个 stdio 进程只服务其启动工作区。并发首调用共用开库结果，进程结束时释放句柄和回执。
let loading;
async function loadWriteDatabase(workspace, databasePath) {
  const db = await openExistingWorkspaceDatabase(workspace, databasePath, false, {openingTimeoutMs:1000});
  try {
    const accounting = await withWorkbenchDatabase(databasePath, db, () => import('./db.mjs'), {existingWrite:true});
    if (accounting.db !== db) {
      // 其他入口已加载会计模块时，单独复核它持有的连接及开库时的物理文件。
      const actual = verifyWorkspaceDatabase(workspace, databasePath, accounting.db, {remember:false});
      if (accounting.databaseFileAtOpen.dev !== actual.dev || accounting.databaseFileAtOpen.ino !== actual.ino) throw mismatch();
      db.close();
    }
    return {db:accounting.db, file:accounting.databaseFileAtOpen, workspace, databasePath};
  } catch (error) {
    if (db.isOpen) db.close();
    throw error;
  }
}

export async function callBuiltinFinanceWrite(name, args, {workspace, databasePath, expectedScope}) {
  if (!workspace || !isAbsolute(databasePath ?? '')) throw mismatch();
  if (process.env.WORKBENCH_DATABASE_MODE === 'readonly') {
    throw Object.assign(new Error('finance_target_readonly'), {code:'finance_target_readonly'});
  }
  if (!canRunBuiltinImport(name) && (!expectedScope || Number(args.accountSetId) !== expectedScope.accountSetId)) throw mismatch();
  const operationId = Object.getOwnPropertyDescriptor(args, 'operationId')?.value;
  return withRequestMetadata({actor:'mcp', operationId, explicit:operationId !== undefined}, async () => {
    annotateFinanceCall({nativeOperationId:currentRequestMetadata().operationId});
    if (JSON.stringify(args).length > 5_000_000) throw Error('body_too_large');
    loading ??= loadWriteDatabase(workspace, databasePath).catch(error => { loading = undefined; throw error; });
    const selected = await loading;
    if (selected.workspace !== workspace || selected.databasePath !== databasePath) throw mismatch();
    const {db, file} = selected;
    const verify = () => {
      const actual = verifyWorkspaceDatabase(workspace, databasePath, db, {remember:false, expectedScope:expectedScope ?? null});
      if (file.dev !== actual.dev || file.ino !== actual.ino) throw mismatch();
      assertBuiltinImportScope(db, name, args, expectedScope);
      return actual;
    };
    verify();
    // 只有内置宿主能用已打开的原库核对重启前的导入回执；入口参数不携带这项能力。
    const importOptions = name === 'book_import_incremental' && args.dryRun === false ? {
      executeRaw: async (tool, input) => {
        const {withBuiltinImportReceipt} = await import('./finance-builtin-import-receipt.mjs');
        const {callAgentTool} = await import('./agent-tools-raw.mjs');
        return withBuiltinImportReceipt(db, {workspace, operationId:currentRequestMetadata().operationId, input, verify},
          execution => callAgentTool(tool, input, execution));
      },
    } : undefined;
    // 保留原生校验、写锁、审计、重放和受限投影；发起宿主持有投影签发的原文引用。
    return withBuiltinImportScope(db, name, args, expectedScope, () =>
      withRequestCommitFence(db, verify, () => callModelTool(name, args, importOptions)));
  });
}
