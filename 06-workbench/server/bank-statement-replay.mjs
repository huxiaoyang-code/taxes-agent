import { listBatchRows } from './bank-storage.mjs';

// 换批时保留同一个 ambiguity_id，裁定始终属于最初的来源行。旧回放的流水号可能尚未回填。
const scopedRows = `FROM bank_batch_rows r
  LEFT JOIN bank_ambiguities a ON a.id=r.ambiguity_id AND a.account_set_id=r.account_set_id
    AND a.bank_account_id=r.bank_account_id AND a.source_id=? AND a.row_index=r.row_index
    AND a.batch_row_sha256=r.row_sha256 AND a.status IN ('resolved_same','resolved_distinct')
  WHERE r.account_set_id=? AND r.bank_account_id=? AND r.batch_id=?`;
const effectiveTransaction = 'COALESCE(a.resolved_transaction_id, r.transaction_id)';

export function statementBatchRows(db, batch) {
  const {account_set_id: accountSetId, bank_account_id: bankAccountId, batch_id: batchId, source_id: sourceId} = batch;
  if (!batch.replay_of_batch) return listBatchRows(db, {accountSetId, bankAccountId, batchId});
  return db.prepare(`SELECT r.row_index, r.status, r.ambiguity_id, ${effectiveTransaction} AS transaction_id
    ${scopedRows} ORDER BY r.row_index`).all(sourceId, accountSetId, bankAccountId, batchId);
}

export function pendingStatementReplayRows(db, batch) {
  return db.prepare(`SELECT COUNT(*) n ${scopedRows} AND r.ambiguity_id IS NOT NULL AND ${effectiveTransaction} IS NULL`)
    .get(batch.source_id, batch.account_set_id, batch.bank_account_id, batch.batch_id).n;
}

// 与原歧义裁定一起提交或一起回滚。保留各批原始回执、replayed 标记、来源备注及审计。
export function resolveStatementReplayRows(db, ambiguity) {
  const affected = db.prepare(`UPDATE bank_batch_rows AS r SET transaction_id=?
    WHERE r.account_set_id=? AND r.bank_account_id=? AND r.ambiguity_id=? AND r.row_index=? AND r.row_sha256=?
      AND r.status='replayed' AND r.transaction_id IS NULL
      AND EXISTS (SELECT 1 FROM bank_batches b
        WHERE b.account_set_id=r.account_set_id AND b.bank_account_id=r.bank_account_id AND b.batch_id=r.batch_id
          AND b.source_id=? AND b.replay_of_batch IS NOT NULL
          AND json_type(CASE WHEN json_valid(b.result_json) THEN b.result_json END, '$.statement')='object')
    RETURNING batch_id`).all(ambiguity.resolved_transaction_id, ambiguity.account_set_id, ambiguity.bank_account_id,
      ambiguity.id, ambiguity.row_index, ambiguity.batch_row_sha256, ambiguity.source_id);
  if (!affected.length) return;
  const finish = db.prepare(`UPDATE bank_batches SET status='completed', updated_at=?
    WHERE account_set_id=? AND bank_account_id=? AND source_id=? AND batch_id=? AND status='pending_review'`);
  for (const {batch_id} of affected) {
    if (!pendingStatementReplayRows(db, {...ambiguity, batch_id})) {
      finish.run(ambiguity.resolved_at, ambiguity.account_set_id, ambiguity.bank_account_id, ambiguity.source_id, batch_id);
    }
  }
}
