// 底稿摘要、人工报告与历史复核共用相同的元金额口径。
import { PROJECTION_NUMBER_LIMIT } from './finance-output-policy.mjs';

export function sumMoney(values) {
  let minor = 0n;
  for (const value of values) {
    if (typeof value !== 'string' || !/^-?\d+\.\d{2}$/.test(value)) return null;
    const negative = value.startsWith('-');
    const digits = negative ? value.slice(1) : value;
    minor += (negative ? -1n : 1n) * BigInt(digits.replace('.', ''));
  }
  const sign = minor < 0n ? '-' : '';
  if (minor < 0n) minor = -minor;
  return `${sign}${minor / 100n}.${String(minor % 100n).padStart(2, '0')}`;
}

function modelMoney(value) {
  const number = typeof value === 'string' && /^-?\d+(\.\d{1,2})?$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(number) && Math.abs(number) <= PROJECTION_NUMBER_LIMIT ? number : null;
}

export function roleAmount(accounting, role, {flow = false, credit = false} = {}) {
  const draft = accounting.reportDraftInputs;
  const code = draft?.accountRoles?.[role];
  const rows = flow ? draft?.incomeAmounts : draft?.amounts;
  if (!code || !Array.isArray(rows)) return null;
  const selected = rows.filter(row => row.code === code || row.code.startsWith(code));
  if (!selected.length) return null;
  let minor = 0n;
  for (const row of selected) minor += BigInt(row.netMinor);
  if (credit) minor = -minor;
  const amount = Number(minor) / 100;
  return Number.isFinite(amount) && Math.abs(amount) <= PROJECTION_NUMBER_LIMIT ? amount : null;
}

export function taxSummary(obligations, ids) {
  return (obligations ?? []).filter(o => !ids || ids.includes(o.obligationId)).map(o => ({
    obligationId: o.obligationId,
    status: o.status,
    ...Object.fromEntries(['due', 'paid', 'difference'].filter(k => Object.hasOwn(o, k)).map(k => [k, modelMoney(o[k])])),
    ...(Object.hasOwn(o, 'paymentState') ? {paymentState: o.paymentState} : {}),
    evidenceState: o.status === 'ready' ? 'native_calculated' : 'check_native_status',
  }));
}

export function workpaperLedgerAmounts(workpaper) {
  const a = workpaper.accounting ?? {};
  return {
    inventory: (a.inventory ?? []).length ? modelMoney(sumMoney(a.inventory.map(i => i.cost))) : null,
    revenue: modelMoney(a.yearRevenue),
    profitBeforeTax: modelMoney(a.yearProfitBeforeTax),
    mainCost: roleAmount(a, 'mainCost', {flow: true}),
    receivable: roleAmount(a, 'receivable'),
    payable: roleAmount(a, 'payable', {credit: true}),
    bank: roleAmount(a, 'bank'),
    salesExpense: roleAmount(a, 'salesExpense', {flow: true}),
    outputVat: (a.vatTransactions ?? []).length ? modelMoney(sumMoney(a.vatTransactions.map(v => v.tax))) : null,
    replayFrom: a.replayFrom ?? null,
    through: workpaper.scope?.period ?? null,
    coverageVerified: a.accountingCoverageVerified === true,
    scopeMeaning: 'replay_range_cumulative_not_single_month',
  };
}
