import { auditCanonicalDigest } from './local-audit.mjs';

// 账库、原始请求和成功终态已由协调器核对。这里对照该终态所指的账套和批次，
// 只从已完成的业务行恢复原计划所用的值。最终的完整返回仍由协调器验 resultDigest。
export function committedImportBatch(db, receipt, batch, sourceBinding, rawBatchId) {
  if (batch?.status !== 'completed' || batch.error_code !== null || batch.error_message !== null ||
      !sourceBinding || sourceBinding.account_set_id !== batch.account_set_id ||
      receipt.targets.accountSetId !== batch.account_set_id ||
      !receipt.resultRefs.some(ref => ref.type === 'account_set' && ref.id === batch.account_set_id)) return null;
  if (typeof rawBatchId === 'string' && !receipt.resultRefs.some(ref =>
    ref.type === 'import_batch_key' && ref.keyDigest === auditCanonicalDigest([rawBatchId]))) return null;

  const stored = JSON.parse(batch.result_json);
  if (stored?.contentFingerprint !== batch.content_fingerprint || stored.mode !== batch.mode ||
      stored.accountSetId !== batch.account_set_id || stored.source?.system !== batch.source_system ||
      stored.source.enterpriseKey !== batch.enterprise_key || !Array.isArray(stored.sourceTrace) ||
      stored.accountSetCreated !== (batch.mode === 'create') ||
      ![stored.accountsAdded, stored.openingBalancesApplied, stored.vouchersCreated, stored.vouchersDeduplicated]
        .every(n => Number.isSafeInteger(n) && n >= 0)) return null;

  const operation = db.prepare(`SELECT prepared_at, finished_at FROM audit_operations
    WHERE database_instance_id=? AND operation_id=? AND attempt=? AND terminal_event_id=?`)
    .get(receipt.databaseInstanceId, receipt.operationId, receipt.attempt, receipt.eventId);
  if (!operation || batch.updated_at > operation.finished_at || sourceBinding.bound_at > batch.updated_at) return null;
  // 首次提交在这次审计事务内写 completed 和新来源，另一操作号的回放只读已有批次。
  const applied = receipt.state === 'succeeded';
  if (applied && batch.updated_at < operation.prepared_at) return null;
  const bindingToCreate = sourceBinding.bound_by === 'append_confirm' && sourceBinding.bound_at >= operation.prepared_at;
  return {stored, bindingToCreate};
}

// 同一次导入的新增科目在事务中按请求顺序逐个插入。AUTOINCREMENT 主键晚于
// 请求中已存在的科目。用批次原计数还原当时的科目表，并检查这些新增行的实际内容。
export function originalImportAccounts(current, requested, addedCount) {
  const first = new Map();
  for (const account of requested) if (!first.has(account.code)) first.set(account.code, account);
  const rows = current.filter(account => first.has(account.code)).sort((a,b) => b.id - a.id);
  if (rows.length !== first.size || addedCount > rows.length) return null;
  const added = new Set();
  for (const row of rows.slice(0, addedCount)) {
    const account = first.get(row.code);
    if (row.name !== account.name || row.category !== account.category || row.direction !== account.direction) return null;
    added.add(row.code);
  }
  return {existing:current.filter(row => !added.has(row.code)), toAdd:requested.filter(row => added.has(row.code))};
}
