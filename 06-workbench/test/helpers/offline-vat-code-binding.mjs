import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';

// 独立列出已验收的封条覆盖范围，避免生产清单漏一项、重复一项仍靠总数通过。
const sharedFiles = [
  'accountant-review-store.mjs','accountant-review-feedback.mjs','accountant-review.mjs','accountant-review-export.mjs',
  'offline-vat-input.mjs','offline-ledger-snapshot.mjs','offline-accounting-readiness.mjs',
  'offline-materials.mjs','offline-material-adapters.mjs','offline-material-store.mjs','offline-invoice-xlsx.mjs',
  'invoice-read-plan.mjs','source-read-plan.mjs','source-read-table.mjs','delivery-workbook.mjs',
  'bank-material-read-plan.mjs','bank-statement-account.mjs','bank-statement-units.mjs',
  'bank-statement-source.mjs','bank-statement-workbook-layout.mjs',
  'offline-contracts.mjs','offline-bookkeeping.mjs','offline-voucher-rules.mjs','offline-task-planner.mjs',
  'material-completeness.mjs','customer-data-request.mjs','tax-calculation.mjs','tax-rule-registry.mjs',
  'enterprise-identity.mjs','import-storage.mjs','bank-import.mjs','money.mjs','accounting-profiles.mjs',
  'local-audit-storage.mjs','local-audit.mjs','local-batch-storage.mjs','database-open-guard.mjs',
];
const entries = {
  history:['offline-vat-history-context.mjs','offline-vat-history-code.mjs','offline-vat-history-worker.mjs'],
  pair:['offline-vat-pair-context.mjs','offline-vat-pair-code.mjs','offline-vat-pair-worker.mjs','../scripts/offline-vat-pair.mjs'],
};
const server = new URL('../../server/',import.meta.url);
export function assertVatCodeBinding(binding,kind) {
  const expected = [...sharedFiles,...entries[kind]].sort().map(name => ({
    name,sha256:createHash('sha256').update(readFileSync(new URL(name,server))).digest('hex'),
  }));
  assert.deepEqual(binding.files.toSorted((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0),expected);
}
