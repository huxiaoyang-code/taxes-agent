
import { DatabaseSync } from 'node:sqlite';
import { resolveDirectFinanceLedger } from './direct-finance-target.mjs';
import { resolveBusinessSessionBinding } from './business-memory.mjs';
import { annotateFinanceCall } from './finance-call-chain.mjs';
import { readTraceCell, readTraceVoucher } from './report-trace-query.mjs';
import { traceVersion, withReportTraceTransaction } from './report-trace-storage.mjs';

const fail = code => { throw Object.assign(new Error(code), { code }); };

function safeSource(source) {
  const { originalId, sha256, format, row, column, page, region, dependencies, status } = source;
  // 结构坐标保留，目录、源字段值和自由原文由工作台就地查阅。
  const location = typeof source.location === 'string' && format === 'json'
    ? source.location.slice(0, 240) : row ? { row, column } : page ? { page, region } : source.location?.slice?.(0, 120);
  return { originalId, sha256, format, location, status, dependencies: dependencies?.map(safeSource) };
}

function safeVoucher(voucher) {
  if (!voucher) return undefined;
  const { voucherId, word, number, period, voucher_date, kind, status, created_at } = voucher;
  return { voucherId, word, number, period, voucher_date, kind, status, created_at };
}

export function projectReportTrace(result) {
  if (result.candidates) return result;
  if (result.items) return { ...result, items: result.items.map(item => ({
    ...item, voucher: safeVoucher(item.voucher), sources: item.sources.map(safeSource),
    pointer: item.pointer && { ...item.pointer, voucher: safeVoucher(item.pointer.voucher) },
    allocation: item.allocation && { original: item.allocation.original, adopted: item.allocation.adopted },
  })) };
  const { reason, method, rules, ...dto } = result;
  const localFields = ['summary', 'voucher_summary', 'account_name', 'auxiliary'];
  const value = result.field === 'auxiliary' ? result.value?.map(({ project, department, party, debitMinor, creditMinor }) =>
    ({ projectId: project?.id, departmentId: department?.id, partyId: party?.id, debitMinor, creditMinor }))
    : localFields.includes(result.field) ? null : result.value;
  const localParams = new URLSearchParams({ trace: 'voucher', set: String(result.accountSetId),
    voucher: String(result.voucher.voucherId), line: String(result.lineNo) });
  if (result.version) localParams.set('version', result.version);
  return { ...dto, value, localValue: localFields.includes(result.field),
    localReview: '/?' + localParams.toString(),
    voucher: safeVoucher(result.voucher), sources: result.sources.map(safeSource),
    reason: result.sourceType === 'system_operation' || result.sourceType === 'derived' && !result.sources.length ? reason : null,
    recordedReason: Boolean(reason), rules: rules?.map((rule, index) => ({ index: index + 1, hasLocator: Boolean(rule.locator) })),
    ...(method && dto.calculation ? { method: dto.calculation.formula ?? null } : {}),
  };
}

export function callReportTrace(args) {
  const binding = resolveDirectFinanceLedger(args.accountSetId);
  const session = resolveBusinessSessionBinding();
  if (session && (session.dbPath !== binding.dbPath || session.scope.databaseInstanceId !== binding.scope.databaseInstanceId
      || session.scope.accountSetId !== args.accountSetId || session.scope.enterpriseKey !== binding.scope.enterpriseKey)) {
    fail('finance_memory_session_conflict');
  }
  const db = new DatabaseSync(binding.dbPath, { readOnly: true });
  try {
    return withReportTraceTransaction(db, () => {
      const observed = db.prepare('SELECT instance_id FROM audit_database_instances WHERE is_active=1').get()?.instance_id;
      if (observed !== binding.scope.databaseInstanceId) fail('finance_target_unavailable');
      const throughPeriod = session?.scope.period;
      if (throughPeriod && (args.period > throughPeriod || args.voucherPeriod > throughPeriod
          || args.version && traceVersion(db, args.accountSetId, { version: args.version })?.period > throughPeriod)) {
        fail('finance_memory_session_conflict');
      }
      const value = args.action === 'cell' ? readTraceCell(db, args.accountSetId, args)
        : readTraceVoucher(db, args.accountSetId, { ...args, throughPeriod });
      const period = value.period ?? value.voucher?.period ?? args.period ?? session?.scope.period ?? null;
      annotateFinanceCall({ scope: { ...binding.scope, period } });
      return projectReportTrace(value);
    });
  } finally { db.close(); }
}