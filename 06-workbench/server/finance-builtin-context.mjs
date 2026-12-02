// 宿主显式提供现有账库。仅在本次只读事务内取得作用域与待投影的账套资料。
import { isAbsolute } from 'node:path';
import { assertWorkbenchDatabase, checkWorkbenchBinding } from './workbench-endpoint-binding.mjs';
import { verifyWorkspaceDatabase } from './workspace-database-identity.mjs';
import { DatabaseSync } from 'node:sqlite';
import { assertRestoreOpenPath, assertRestoreWritable } from './local-restore-control.mjs';
import { accountSetProfileForControls } from './period-end-controls.mjs';
import { getAccountSetEnterprise } from './import-storage.mjs';
import { annotateFinanceCall } from './finance-call-context.mjs';
import { callModelTool, MODEL_TOOL_INVENTORY, MODEL_ADAPTER_VERSION } from './finance-model-adapter.mjs';
import { safeErrorProjection } from './finance-output-policy.mjs';
import { currentRequestMetadata, extractOperationMetadata, withRequestMetadata } from './local-audit-coordinator.mjs';

function reject(code) {
  throw Object.assign(new Error(code), { code });
}

function openContextDatabase(workspace) {
  const path = process.env.FINANCE_DATABASE_PATH;
  if (!path || !isAbsolute(path)) reject('finance_target_database_required');
  try {
    // 两个宿主首次读取同一 WAL 时，另一只读连接可能正在恢复共享内存索引。
    const busyTimeoutMs = workspace ? 1000 : 0;
    assertRestoreOpenPath(path, {busyTimeoutMs});
    return new DatabaseSync(path, {readOnly:true, timeout:busyTimeoutMs});
  } catch (error) {
    // 此入口不向模型回传路径及操作系统错误。
    if (workspace && [5,6].includes(error.errcode & 255)) reject('finance_target_unavailable');
    reject('finance_target_database_invalid');
  }
}

export function assertModelDatabaseScope(db, expectedScope) {
  const active = db.prepare('SELECT instance_id FROM audit_database_instances WHERE is_active=1').all();
  if (active.length !== 1 || typeof active[0].instance_id !== 'string' || !active[0].instance_id) {
    reject('finance_target_instance_ambiguous');
  }
  const { accountSetId, enterpriseKey, databaseInstanceId } = expectedScope ?? {};
  if (!Number.isSafeInteger(accountSetId) || accountSetId <= 0 ||
      !enterpriseKey || typeof enterpriseKey !== 'string' || active[0].instance_id !== databaseInstanceId) {
    reject('finance_method_backend_identity_mismatch');
  }
  const bindings = db.prepare(`SELECT b.enterprise_key FROM account_sets a
    JOIN import_enterprise_account_sets b ON b.account_set_id=a.id WHERE a.id=?`).all(accountSetId);
  if (bindings.length !== 1 || bindings[0].enterprise_key !== enterpriseKey) {
    reject('finance_method_backend_identity_mismatch');
  }
}

// 调用方在同一只读快照上检查库、企业与账套，然后执行领域查询。结束即释放连接。
export async function withBuiltinReadDatabase({expectedScope, apiBase, workspace}, read) {
  const db = openContextDatabase(workspace);
  try {
    try {
      db.exec('BEGIN');
      assertRestoreWritable(db);
      assertModelDatabaseScope(db, expectedScope);
    } catch (error) {
      if (error.code === 'finance_method_backend_identity_mismatch' || error.code === 'finance_target_instance_ambiguous') throw error;
      reject('finance_target_unavailable');
    }
    if (apiBase !== undefined) assertWorkbenchDatabase(apiBase, db);
    if (workspace) verifyWorkspaceDatabase(workspace, process.env.FINANCE_DATABASE_PATH, db);
    return await read(db);
  } finally {
    if (db.isOpen) db.close();
  }
}

// 接收通过模型快照的参数。目录只查本账套，批次先查归属，其他查询沿用原生接口。
export function executeBoundModelRead(db, name, args, scope, executeRaw) {
  const {accountSetId} = scope;
  if (args.accountSetId !== accountSetId) reject('model_scope_mismatch');
  if (MODEL_TOOL_INVENTORY.context.includes(name)) {
    const {set} = accountSetProfileForControls(db, accountSetId);
    getAccountSetEnterprise(db, accountSetId);
    const periods = db.prepare('SELECT period, status FROM periods WHERE account_set_id=? ORDER BY period').all(accountSetId);
    return {account_sets:[set], periods};
  }
  if (name === 'book_import_batch') {
    const batchId = (args.batchId ?? args.batch_id).trim();
    const owner = db.prepare('SELECT account_set_id, enterprise_key FROM import_batches WHERE batch_id=?').get(batchId);
    if (owner && (owner.account_set_id !== accountSetId || owner.enterprise_key !== scope.enterpriseKey)) reject('model_scope_mismatch');
  }
  return executeRaw(name, args);
}

export function callBuiltinFinanceContext(name, args = {}, { expectedScope, apiBase, workspace } = {}) {
  if (name !== 'account_context' && name !== 'finance_context_resolve') reject('model_tool_unknown');
  const operationId = Object.getOwnPropertyDescriptor(args, 'operationId')?.value;
  return withRequestMetadata({ actor: 'mcp', operationId, explicit: operationId !== undefined }, async () => {
    annotateFinanceCall({ nativeOperationId: currentRequestMetadata().operationId });
    if (JSON.stringify(args).length > 5_000_000) reject('body_too_large');

    // 先识别须整套重启的旧工作台，即使本地账库尚未创建也给出相同的恢复指引。
    if (apiBase !== undefined) await checkWorkbenchBinding(apiBase, process.env.FINANCE_DATABASE_PATH);
    return withBuiltinReadDatabase({expectedScope, apiBase, workspace}, async db => {
      let payload;
      try {
        ({ payload } = extractOperationMetadata(args, { actor: 'mcp' }));
      } catch (error) {
        return { ...safeErrorProjection(error, { operation: name }),
          adapter: MODEL_ADAPTER_VERSION, channel: 'model', rawValuesIncluded: false };
      }
      return await callModelTool(name, payload, {queryScope:expectedScope,
        executeRaw:(tool, normalized) => executeBoundModelRead(db, tool, normalized, expectedScope)});
    });
  });
}
