// 银行批次失败写回与回读。调用者拥有事务，已完成的批次受原有状态条件保护。

export const nowIso = () => new Date().toISOString();

// ------------------------------------------------------------------ 批次
export function getBatch(db, { accountSetId, bankAccountId, batchId }) {
  return db.prepare(`SELECT * FROM bank_batches
                      WHERE account_set_id=? AND bank_account_id=? AND batch_id=?`)
    .get(accountSetId, bankAccountId, batchId) || null;
}

/**
 * 记录失败批次（业务事务回滚之后单独写入，仅审计用途，不含业务状态）。
 * 不吞原始错误：调用方在 catch 中调用本函数后必须重新抛出原错误。
 *
 * 只允许更新「failed」状态的同名批次（同一批次重试再失败）。已完成（completed）与
 * 未决（pending_review）批次永远不会被失败审计覆写：前者保护既有成果，后者保护
 * 尚未判定完的疑似重复证据与批次状态。
 */
export function markBatchFailed(db, {
  accountSetId, bankAccountId, batchId, sourceId, currency, period, contentSha256,
  mappingFingerprint, normalizationVersion, errorCode, errorMessage,
}) {
  const at = nowIso();
  db.prepare(`INSERT INTO bank_batches
                (account_set_id, bank_account_id, source_id, batch_id, currency, period,
                 content_sha256, mapping_fingerprint, normalization_version, status,
                 row_count, imported_rows, reused_rows, ambiguous_rows, attempts,
                 replay_of_batch, result_json, error_code, error_message, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,'failed',0,0,0,0,1,NULL,'{}',?,?,?,?)
              ON CONFLICT(account_set_id, bank_account_id, batch_id) DO UPDATE SET
                status='failed',
                updated_at=excluded.updated_at,
                attempts=bank_batches.attempts + 1,
                error_code=excluded.error_code,
                error_message=excluded.error_message
              WHERE bank_batches.status = 'failed'`)
    .run(accountSetId, bankAccountId, sourceId, batchId, currency, period,
      contentSha256, mappingFingerprint, normalizationVersion,
      String(errorCode ?? "").slice(0, 120), String(errorMessage ?? "").slice(0, 2000), at, at);
  return getBatch(db, { accountSetId, bankAccountId, batchId });
}
