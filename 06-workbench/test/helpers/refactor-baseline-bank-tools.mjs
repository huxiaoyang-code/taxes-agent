import assert from 'node:assert/strict';

// 单独登记获准暂停的宿主工具，保持 Step 0 原始清单、顺序与契约可独立对照。
export const suspendedBankTools = Object.freeze([
  'bank_accounts', 'bank_import_preview', 'bank_batches', 'bank_transactions', 'bank_ambiguities',
  'bank_candidates', 'bank_matches', 'bank_status', 'bank_audit', 'bank_account_register',
  'bank_import', 'bank_ambiguity_resolve', 'bank_confirm', 'bank_cancel', 'bank_reconcile',
]);
const suspended = new Set(suspendedBankTools);

export function withoutSuspendedBankTools(tools, {alreadyDisabledAllowed = false} = {}) {
  const nameOf = tool => typeof tool === 'string' ? tool : tool.name;
  const removed = tools.map(nameOf).filter(name => suspended.has(name));
  if (alreadyDisabledAllowed && removed.length === 0) return tools;
  assert.deepEqual(removed.sort(), [...suspendedBankTools].sort(), '基准必须完整包含获准暂停的 15 个银行工具');
  return tools.filter(tool => !suspended.has(nameOf(tool)));
}
