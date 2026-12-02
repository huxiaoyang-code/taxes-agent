// 部分业务模块在加载时会创建账库并执行迁移。HTTP 入口取得监听端口后才加载它们。
import { db } from './db.mjs';
import { callAgentTool } from './agent-tools.mjs';
import { callModelTool } from './finance-model-entry.mjs';
import { assertModelDatabaseScope, executeBoundModelRead } from './finance-builtin-context.mjs';
import { assertBuiltinImportScope, withBuiltinImportScope } from './finance-builtin-imports.mjs';
import { withRequestCommitFence } from './local-commit-fence.mjs';
import { getImportBatch } from './import-incremental.mjs';
import { withAuditSavepoint } from './local-audit-storage.mjs';
export * as A from './accounting.mjs';
export { db };
export { databaseFileAtOpen } from './db.mjs';
export { withRequestMetadata, operationErrorEvidence } from './local-audit-coordinator.mjs';
export { getImportBatch };
export { importIncremental } from './import-incremental.mjs';
export { buildOfficeExport } from './report-office-export.mjs';
export { listTaxReportTemplates, assessTaxReportReadiness, buildTaxReportExport } from './tax-report-format.mjs';
export { listAccountingProfiles } from './accounting-profiles.mjs';
export { COA, STANDARDS } from './coa.mjs';
export { callAgentTool };
export { callAgentModelTool, decodeFiles, ToolError, taxBrowserSessions, AUXILIARY_ACTION_TO_TOOL, prepareBankDraft } from './agent-tools.mjs';
export { readLocalReference, computeLocalReference } from './finance-model-entry.mjs';
export { isBoundModelRead } from './finance-model-adapter.mjs';
export { canRunBuiltinImport } from './finance-builtin-imports.mjs';
export { needsBoundQuery } from './query-view-contract.mjs';
export { isLoopbackAddress, checkLocalOrigin } from './tax-local-boundary.mjs';
export { BANK_ACTION_TO_TOOL, bankLocalDrafts, BankDraftError } from './bank-local-drafts.mjs';

export function callBoundAgentModelTool(name, body, scope) {
  function executeRaw(tool, args) {
    // 在工作台同一同步读事务中完成批次归属核对与原有明细读取。
    if (tool === 'book_import_batch') {
      return withAuditSavepoint(db, () => executeBoundModelRead(db, tool, args, scope,
        () => getImportBatch(args.batchId ?? args.batch_id)));
    }
    return executeBoundModelRead(db, tool, args, scope, callAgentTool);
  }
  return callModelTool(name, body, {queryScope:scope, executeRaw});
}

export function callBoundAgentImport(name, body, scope) {
  async function withImportScope(tool, args, run) {
    function verify() {
      assertModelDatabaseScope(db, scope);
      assertBuiltinImportScope(db, tool, args, scope);
    }
    try {
      return await withBuiltinImportScope(db, tool, args, scope, () => withRequestCommitFence(db, verify, run));
    } catch (error) {
      if (error.code !== 'finance_memory_session_conflict') throw error;
      throw Object.assign(new Error('model_scope_mismatch'), {code:'model_scope_mismatch'});
    }
  }
  return callModelTool(name, body, {executeRaw:callAgentTool, withImportScope});
}
