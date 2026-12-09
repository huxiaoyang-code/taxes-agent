
import { DatabaseSync } from 'node:sqlite';
import { resolveDirectFinanceLedger } from './direct-finance-target.mjs';
import { resolveBusinessSessionBinding } from './business-memory.mjs';
import { annotateFinanceCall } from './finance-call-chain.mjs';
import { readTraceCell, readTraceVoucher, traceRowReference } from './report-trace-query.mjs';
import { traceVersion, withReportTraceTransaction } from './report-trace-storage.mjs';

const fail = code => { throw Object.assign(new Error(code), { code }); };

const knownJsonKeys = new Set([
  'account', 'accountCode', 'accounts', 'amount', 'amounts', 'areas', 'bank', 'cash', 'closing', 'code', 'credit',
  'date', 'dates', 'debit', 'department', 'description', 'direction', 'entries', 'gross', 'items', 'lines', 'net',
  'number', 'numberRaw', 'opening', 'opening_balances', 'period', 'purpose', 'rows', 'shares', 'summary', 'tax', 'total', 'transactions', 'use', 'value', 'vouchers', 'word',
  '金额', '借方', '贷方', '摘要', '日期', '用途', '面积', '科目', '合计',
]);
const standardWords = new Set(['记','收','付','转','现收','现付','银收','银付']);
const voucherKinds = new Set(['normal','carryforward','depreciation','correction','red']);
const privateFields = new Set(['summary', 'voucher_summary', 'account_name', 'auxiliary']);
const accountCode = value => typeof value === 'string' && /^\d{1,32}$/.test(value) ? value : null;
const numericText = value => typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(value) ? value : null;

function safeSource(source) {
  const { originalId, positionId, sha256, format, row, column, page, region, sheetIndex, dependencies,
    status, inputPointer, valueMatched, role, issue } = source;
  // 结构化资料的自由键名也可能含业务原文。未知键由本机的精确定位复核。
  const pointer = source.location;
  const jsonLocation = typeof pointer === 'string' && /^\/(?!$)/.test(pointer)
    && pointer.slice(1).split('/').every(key => knownJsonKeys.has(key) || /^\d{1,8}$/.test(key)) ? pointer : null;
  const location = format === 'json' ? jsonLocation
    : row ? { ...(sheetIndex ? { sheetIndex } : {}), row, column: Number.isSafeInteger(column) ? column : undefined }
    : page ? { page, region } : null;
  return { originalId, positionId, sha256, format, location, status, inputPointer, valueMatched, role, issue, dependencies: dependencies?.map(safeSource) };
}

function safeVoucher(voucher) {
  if (!voucher) return undefined;
  const { voucherId, word, number, period, voucher_date, kind, status, created_at } = voucher;
  return { voucherId, word: standardWords.has(word) ? word : null, number, period, voucher_date,
    kind: voucherKinds.has(kind) ? kind : null, status, created_at };
}

function safeCalculation(calculation, value, unit) {
  if (!calculation) return calculation;
  if (unit !== 'CNY') return { formula: calculation.formula, originalResult: value };
  const { rule, formula, rounding, direction, field, original, originalResult, result, difference, signedResult,
    assetId, startPeriod, acquiredPeriod, residualRate, lifeMonths, periodIndex, accumulatedBefore, residual,
    scheduled, remaining, remainderPart, remainder, part, amounts, basis, allocated, operands } = calculation;
  const safeOperands = operands?.map(operand => {
    if (typeof operand === 'string') return numericText(operand) ?? (/^[¥￥]?\s*[+-]?\d[\d,.]*\s*$/.test(operand) ? operand : null);
    const { code, natural, sign, balance } = operand;
    return { code: accountCode(code), natural, sign, balance: balance && {
      opening: balance.opening, debit: balance.debit, credit: balance.credit, net: balance.net,
    } };
  });
  return { rule, formula, rounding, direction, field, original, originalResult, result, difference, signedResult,
    assetId, startPeriod, acquiredPeriod, residualRate, lifeMonths, periodIndex, accumulatedBefore, residual, scheduled,
    remaining, remainderPart, remainder, part, amounts, basis, allocated, operands: safeOperands };
}

// 只投影有确定业务含义的原件用途枚举。自由理由和未登记的用途值通过本机引用查看。
const businessUses = new Set(['行政办公用房','行政办公用途','行政办公','办公用房','办公用途',
  '物业管理','管理部门','销售部门','生产车间','销售用房','生产用房']);
const purposeLocation = /\/(?:use|purpose|用途)$/;
const numberedRule = /^(?:第[\d一二三四五六七八九十百]+[条款项页行节章节](?:[、／ ]|$)){1,4}$/;
const isCodeField = field => ['code', 'account_code', 'account_name'].includes(field);

const categoryLabel = Object.freeze({ operating: '经营活动', investing: '投资活动', financing: '筹资活动' });

function safeCellRow({ accountSetId, version, kind, column }, { row, label }) {
  // 月度现金流逐科目行的标题来自账套。固定表式的行名来自报表规则。
  const cashAccount = kind === 'cash-flow-statement' && /^(operating|investing|financing):(.+)$/.exec(row);
  if (!cashAccount) return { row, label };
  const [, category, rawCode] = cashAccount, code = accountCode(rawCode);
  const reference = code ? row : traceRowReference(row);
  const local = new URLSearchParams({ trace: 'cell', set: String(accountSetId), version, kind, row: reference, column });
  return { row: reference, label: categoryLabel[category] + (code ? ' · 科目 ' + code : ' · 科目明细'),
    localLabel: true, localReview: '/?' + local };
}

function safeCellGap(gap) {
  if (typeof gap === 'string') return gap;
  const { code, severity, reportKind, accountCode: account, matchedRoot, reason, reasons, amountMinor, rowId } = gap;
  return { code, severity, reportKind, accountCode: accountCode(account), matchedRoot: accountCode(matchedRoot), reason, reasons, amountMinor, rowId };
}

function safeRule(rule) {
  if (!rule) return rule;
  const { method, profileId, mappingVersion, rowId, kind, natural, terms, reclassifications, inputs, ruleSource } = rule;
  return { method, profileId, mappingVersion, rowId, kind, natural, terms, inputs: inputs?.map(safeRule), ruleSource,
    reclassifications: reclassifications?.map(item => ({
      accountCode: accountCode(item.accountCode), fromRowId: item.fromRowId, toRowId: item.toRowId,
    })) };
}

function safeCellCalculation(calculation) {
  if (!calculation) return calculation;
  const { rules, formula, rounding, terms, termCount, originalResult, recalculated, difference } = calculation;
  return { rules: safeRule(rules), formula, rounding, termCount, originalResult, recalculated, difference,
    terms: terms.map(({ code, ...term }) => ({
      ...term, code: /^(?:(?:operating|investing|financing|quarter:line):)?\d+$/.test(code) ? code : traceRowReference(code),
    })) };
}

const safeCashLines = lines => lines?.map(line => typeof line === 'number' ? line : ({
  entryId: line.entryId, lineNo: line.lineNo, field: line.field, amount: line.amount, code: accountCode(line.code),
}));

function safeCellItem(item) {
  const { kind, voucher, entryId, lineNo, pointer, accountCode: account, amount, sources, evidenceGaps,
    evidenceStatus, evidenceIssue, adoptedAmount, cashLines, attribution, allocation, flowCalculation } = item;
  return { kind, voucher: safeVoucher(voucher), entryId, lineNo, accountCode: accountCode(account),
    pointer: pointer && { entryId: pointer.entryId, lineNo: pointer.lineNo, field: pointer.field, voucher: safeVoucher(pointer.voucher) },
    amount, sources: sources.map(safeSource), evidenceGaps, evidenceStatus, evidenceIssue, adoptedAmount,
    cashLines: safeCashLines(cashLines), attribution,
    allocation: allocation && { original: allocation.original, adopted: allocation.adopted },
    flowCalculation: flowCalculation && { ...flowCalculation, cashLines: safeCashLines(flowCalculation.cashLines) } };
}

function safeReportCell(result) {
  const { accountSetId, version, edition, period, generatedAt, kind, column } = result;
  const scope = { accountSetId, version, edition, period, generatedAt, kind, column };
  if (result.candidates) return { ...scope, status: result.status,
    candidates: result.candidates.map(candidate => safeCellRow(scope, candidate)) };
  const { table, form, columnLabel, sourcePeriods, reportAmount, sum, difference, amountStatus,
    evidenceStatus, pageEvidenceStatus, gaps, pageGaps, view, items, offset, limit, totalCount,
    evidenceCoverage, nextOffset, calculation } = result;
  return { ...scope, ...safeCellRow(scope, result), table, form, columnLabel, sourcePeriods, reportAmount,
    sum, difference, amountStatus, evidenceStatus, pageEvidenceStatus, gaps: gaps.map(safeCellGap), pageGaps,
    view, items: items.map(safeCellItem), offset, limit, totalCount, evidenceCoverage, nextOffset,
    ...(calculation ? { calculation: safeCellCalculation(calculation) } : {}) };
}

export function projectReportTrace(result) {
  if (result.kind) return safeReportCell(result);
  if (result.candidates) return { ...result, candidates: result.candidates.map(safeVoucher) };
  const { reason, systemReason, method, rules, calculation, selectionAmount, valueMatched, inputPointer, ...dto } = result;
  const isLocal = privateFields.has(result.field) || result.field === 'word' && !standardWords.has(result.value)
    || result.field === 'kind' && !voucherKinds.has(result.value)
    || isCodeField(result.field) && result.field !== 'account_name' && accountCode(result.value) === null;
  const value = result.field === 'auxiliary' ? result.value?.map(({ project, department, party, debitMinor, creditMinor }) =>
    ({ projectId: project?.id, departmentId: department?.id, partyId: party?.id, debitMinor, creditMinor }))
    : isLocal ? null : result.value;
  const localParams = new URLSearchParams({ trace: 'field', set: String(result.accountSetId),
    voucher: String(result.voucher.voucherId), line: String(result.lineNo), entry: String(result.entryId), field: result.field });
  if (result.version) localParams.set('version', result.version);
  const localReview = '/?' + localParams.toString();
  const safeCalc = safeCalculation(calculation, value, result.unit);
  const recordedReason = Boolean(reason);
  const reasonRef = recordedReason ? localReview + '#trace-recorded-reason' : null;
  const facts = result.sourceType === 'recorded_judgment' && isCodeField(result.field)
    ? result.sources.filter(source => !source.observation && businessUses.has(source.selectedValue)
        && purposeLocation.test(source.location ?? ''))
      .map(source => ({ fact: 'recorded_use', value: source.selectedValue, source: safeSource(source) }))
    : [];
  const selectedAmount = selectionAmount && {
    inputPointer: selectionAmount.inputPointer,
    calculation: safeCalculation(selectionAmount.calculation, null, 'CNY'),
    sources: selectionAmount.sources.map(safeSource),
  };
  const selectionReason = facts.length ? '当时用于科目选择的原件用途为' + facts.map(fact => fact.value).join('、') : null;
  return { ...dto, value, localValue: isLocal, localReview, voucher: safeVoucher(result.voucher),
    sources: result.sources.map(safeSource), reason: selectionReason ?? systemReason, recordedReason, reasonRef,
    reasonStatus: !recordedReason ? 'missing' : reason === systemReason ? 'available' : 'local_review',
    ...(valueMatched !== undefined ? { recordedBasis: {
      inputPointer, transform: result.transform ?? null, valueMatched, adoptedValue: value, facts,
      ...(selectedAmount ? { relatedAllocation: selectedAmount } : {}),
    } } : {}),
    ...(rules ? { rules: rules.map((rule, index) => ({
      index: index + 1, hasLocator: Boolean(rule.locator),
      ...(numberedRule.test(rule.locator ?? '') ? { locator: rule.locator } : {}), reference: localReview + '#trace-rule-' + (index + 1),
    })) } : {}),
    ...(calculation !== undefined ? { calculation: safeCalc, method: safeCalc?.formula ?? null } : {}),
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