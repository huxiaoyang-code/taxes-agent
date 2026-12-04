import { copyDomainRequest } from './local-audit-coordinator.mjs';
import { importReviewedBankRows, previewBankImport } from './bank-reconciliation.mjs';
import { compareStatementRows, requireStatementConfirmation } from './bank-statement-comparison.mjs';

function preview(db, checked) {
  const compare = () => compareStatementRows(db, checked, previewBankImport(db, checked)).view;
  if (db.isTransaction) return compare();
  db.exec('BEGIN');
  try { return compare(); }
  finally { db.exec('ROLLBACK'); } // 预检在同一只读快照中结束。
}

export function previewStatementBook(db, options) {
  return preview(db, copyDomainRequest(options));
}

export function importStatementBook(db, options) {
  const checked = copyDomainRequest(options);
  requireStatementConfirmation(preview(db, checked), checked.confirmDigest);
  return importReviewedBankRows(db, checked);
}
