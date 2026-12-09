
import { createHash } from 'node:crypto';
import {
  DEFAULT_TRACE_PAGE, STATEMENT_TITLES, auxiliaryRowsSql, hasAuxiliary, minor, parseTraceJson,
  replayTraceSlot, traceError, traceInstalled, traceSlotPage, traceVersion, traceVersionHeader, yuan,
} from './report-trace-storage.mjs';
import {
  activeVoucherSide, describeVoucherField, loadPinnedOriginal, mappingEvidence, presentedSource, summarizeEvidence,
} from './report-trace-basis.mjs';
import { formatCents } from './money.mjs';

import { TRACE_FIELDS } from './report-trace-contract.mjs';
const idValid = value => Number.isSafeInteger(value) && value > 0;
const pages = ({ offset = 0, limit = DEFAULT_TRACE_PAGE }) => {
  if (!Number.isSafeInteger(offset) || offset < 0 || !idValid(limit) || limit > 100) throw traceError('report_trace_page_invalid');
  return { offset, limit };
};

function assertAccountSet(db, id) {
  if (!idValid(id) || !db.prepare('SELECT 1 FROM account_sets WHERE id=?').get(id)) throw traceError('account_set_not_found');
}
function voucherIdentity(row) {
  return {
    voucherId: row.voucher_id, word: row.word, number: row.number, period: row.period,
    voucher_date: row.voucher_date, kind: row.kind, status: row.status,
    summary: row.summary, created_at: row.created_at,
  };
}

function findVoucher(db, setId, snapshot, { voucherId, word, number, voucherPeriod, throughPeriod }) {
  const archive = Boolean(snapshot);
  const basisTable = traceInstalled(db) ? ' LEFT JOIN report_trace_voucher_basis b ON b.voucher_id=v.id AND b.account_set_id=v.account_set_id' : '';
  const select = archive ? "SELECT v.* FROM report_trace_vouchers v WHERE v.snapshot_id=?"
    : `SELECT v.id voucher_id,v.*,${basisTable ? 'b.basis' : 'NULL basis'} FROM vouchers v${basisTable} WHERE v.account_set_id=?`;
  const params = [snapshot?.id ?? setId];
  const predicates = [];
  if (voucherId !== undefined) {
    if (!idValid(voucherId)) throw traceError('report_trace_voucher_invalid');
    predicates.push(archive ? 'v.voucher_id=?' : 'v.id=?');
    params.push(voucherId);
  } else {
    if (typeof word !== 'string' || !word.trim() || !idValid(number)) throw traceError('report_trace_voucher_invalid');
    predicates.push('v.word=?', 'v.number=?');
    params.push(word, number);
  }
  if (voucherPeriod !== undefined) {
    predicates.push('v.period=?');
    params.push(voucherPeriod);
  }
  if (throughPeriod !== undefined) {
    predicates.push('v.period<=?');
    params.push(throughPeriod);
  }
  return db.prepare(`${select} AND ${predicates.join(' AND ')} ORDER BY v.period,voucher_id LIMIT 101`).all(...params);
}

function entryRows(db, setId, snapshot, voucherId, lineNo) {
  const byLine = lineNo !== undefined;
  const suffix = `${byLine ? ' AND e.line_no=?' : ''} ORDER BY e.line_no,e.${snapshot ? 'entry_id' : 'id'}`;
  if (snapshot) return db.prepare(`SELECT e.*,a.name account_name FROM report_trace_entries e
    LEFT JOIN report_trace_accounts a ON a.snapshot_id=e.snapshot_id AND a.code=e.code
    WHERE e.snapshot_id=? AND e.voucher_id=?${suffix}`).all(snapshot.id, voucherId, ...(byLine ? [lineNo] : []));
  const auxJoin = hasAuxiliary(db);
  const auxiliary = auxJoin ? `(${auxiliaryRowsSql('a.account_set_id=v.account_set_id AND a.entry_id=e.id')})` : null;
  // 子查询只探查命中的分录辅助索引。
  const selections = auxiliary ? `(SELECT allocations FROM ${auxiliary}) auxiliary` : 'NULL auxiliary';
  const auxBasis = traceInstalled(db) ? '(SELECT basis FROM report_trace_auxiliary_basis b WHERE b.entry_id=e.id AND b.account_set_id=v.account_set_id)' : 'NULL';
  return db.prepare(`SELECT e.id entry_id,e.*,a.name account_name,${selections},${auxBasis} auxiliary_basis
    FROM voucher_entries e JOIN vouchers v ON v.id=e.voucher_id
    LEFT JOIN accounts a ON a.account_set_id=v.account_set_id AND a.code=e.code
    WHERE v.account_set_id=? AND e.voucher_id=?${suffix}`).all(setId, voucherId, ...(byLine ? [lineNo] : []));
}

function entryIdentity(row, archive) {
  const money = value => {
    try { return archive ? yuan(value) : yuan(minor(value)); }
    catch { return null; }
  };
  const debit = money(row.debit), credit = money(row.credit);
  return {
    entryId: row.entry_id, lineNo: row.line_no, code: row.code, account_name: row.account_name ?? null,
    debit, credit, summary: row.summary, auxiliary: parseTraceJson(row.auxiliary) ?? [], auxiliaryBasis: parseTraceJson(row.auxiliary_basis),
  };
}
function fieldValue(voucher, entry, field) {
  if (field === 'line_no') return entry.lineNo;
  if (field === 'entry_id') return entry.entryId;
  if (field === 'account_code') return entry.code;
  if (field === 'voucher_summary') return voucher.summary;
  if (field === 'direction' || field === 'amount') {
    const active = activeVoucherSide(entry);
    return field === 'direction' ? active : active ? entry[active] : null;
  }
  return (Object.hasOwn(entry, field) ? entry[field] : voucher[field]) ?? null;
}

export function readTraceVoucher(db, accountSetId, options = {}) {
  assertAccountSet(db, accountSetId);
  const snapshot = options.version !== undefined ? traceVersion(db, accountSetId, { version: options.version }) : null;
  if (options.version !== undefined && !snapshot) throw traceError('report_trace_version_not_found');
  const matches = findVoucher(db, accountSetId, snapshot, options);
  if (!matches.length) throw traceError('voucher_not_found');
  if (matches.length > 1) return { status: 'ambiguous', more: matches.length > 100,
    candidates: matches.slice(0, 100).map(row => {
      const { voucherId, period, word, number, voucher_date } = voucherIdentity(row);
      return { voucherId, period, word, number, voucher_date };
    }) };
  const raw = matches[0], voucher = voucherIdentity(raw), basis = parseTraceJson(raw.basis);
  const { field, lineNo, depth, entryId } = options;
  const cache = new Map();
  const scope = { accountSetId, version: snapshot?.version ?? null, edition: snapshot?.edition ?? null };
  if (field) {
    if (!TRACE_FIELDS.includes(field) || !idValid(lineNo)) throw traceError('report_trace_field_invalid');
    const entries = entryRows(db, accountSetId, snapshot, voucher.voucherId, lineNo);
    if (entries.length !== 1) throw traceError(entries.length ? 'report_trace_line_ambiguous' : 'report_trace_line_not_found');
    const entry = entryIdentity(entries[0], snapshot);
    if (entryId !== undefined && entryId !== entry.entryId) throw traceError('report_trace_line_not_found');
    return { ...scope, voucher, entryId: entry.entryId, lineNo,
      ...describeVoucherField({ voucher, entry, field, basis, value: fieldValue(voucher, entry, field), deep: depth, cache, auxiliaryBasis: entry.auxiliaryBasis }) };
  }
  const entries = entryRows(db, accountSetId, snapshot, voucher.voucherId, undefined).map(row => {
    const entry = entryIdentity(row, snapshot);
    const amount = describeVoucherField({ voucher, entry, field: 'amount', basis, value: fieldValue(voucher, entry, 'amount'), cache });
    const support = (basis?.mappings ?? []).filter(mapping => mapping.inputPointer.startsWith('/entries/' + (entry.lineNo - 1) + '/'))
      .flatMap(mapping => mappingEvidence(mapping, cache).sources);
    return { ...entry, amount, sources: distinctSources(support) };
  });
  const sources = distinctSources([
    ...entries.flatMap(e => e.sources), ...(basis?.mappings ?? []).filter(m => !m.inputPointer.startsWith('/entries/'))
      .flatMap(mapping => mappingEvidence(mapping, cache).sources),
  ]);
  return { ...scope, voucher, entries, sources };
}

function distinctSources(sources) {
  return [...new Map(sources.map(s => [JSON.stringify([s.originalId, s.sha256, s.location]), s])).values()];
}

function readFlowEvidence(db, id, row) {
  const basis = parseTraceJson(row.basis);
  if (!row.entry_id || basis?.lineNo) return basis;
  const line = db.prepare('SELECT line_no FROM report_trace_entries WHERE snapshot_id=? AND entry_id=?').get(id, row.entry_id);
  return { ...basis, lineNo: line?.line_no };
}

function entryPointer(voucher, lineNo, row, term, flow) {
  if (!lineNo) return null;
  const axis = flow?.field ?? (term.axis === 'cash' || term.axis === 'net' ? 'amount' : term.axis);
  return { voucher, lineNo, field: axis, entryId: row.entry_id };
}

export const traceRowReference = id => 'row:' + createHash('sha256').update(id).digest('hex');

export function readTraceCell(db, accountSetId, options) {
  assertAccountSet(db, accountSetId);
  const { offset, limit } = pages(options);
  const view = options.view ?? 'all';
  if (!['all', 'gaps'].includes(view)) throw traceError('report_trace_page_invalid');
  const version = traceVersion(db, accountSetId, options);
  if (!version) throw traceError('report_trace_version_not_found');
  const sheet = JSON.parse(version.reports).find(table => table.kind === options.kind);
  const opaqueRow = /^row:[a-f0-9]{64}$/.test(options.row ?? '');
  const byId = sheet?.rows.find(item => (opaqueRow ? traceRowReference(item.id) : item.id) === options.row);
  const rows = byId ? [byId] : sheet?.rows.filter(item => item.label === options.row) ?? [];
  const column = sheet?.columns.find(col => col.key === options.column || col.label === options.column);
  if (rows.length > 1 && column) return { ...traceVersionHeader(version), kind: sheet.kind,
    status: 'ambiguous', column: column.key, candidates: rows.map(({ id, label }) => ({ row: id, label })) };
  const row = rows[0];
  const cell = row && column && Object.hasOwn(row.cells, column.key) ? row.cells[column.key] : null;
  if (!cell) throw traceError('report_trace_cell_not_found');
  const cache = new Map(), items = [];
  const readVoucher = db.prepare('SELECT * FROM report_trace_vouchers WHERE snapshot_id=? AND voucher_id=?');
  let skip = offset;
  for (const term of cell.terms) {
    if (skip >= term.count) { skip -= term.count; continue; }
    if (items.length >= limit) break;
    for (const detail of traceSlotPage(db, version.id, term, skip, limit - items.length)) {
      const amount = detail.contribution == null ? null : yuan(BigInt(detail.contribution) * BigInt(term.sign));
      if (term.bucket === 'opening') {
        const opening = parseTraceJson(detail.basis);
        const sources = (opening?.sources ?? []).map(s => presentedSource(s, cache));
        const issue = opening?.issue;
        const evidenceGaps = [...(opening?.gaps ?? (opening ? [] : ['opening_amount_evidence_missing']))];
        if (issue && !evidenceGaps.some(gap => ['opening_primary_source_not_captured',
          'opening_corroboration_not_captured', 'opening_evidence_capture_incomplete'].includes(gap))) {
          evidenceGaps.push('opening_evidence_capture_incomplete');
        }
        const evidenceStatus = summarizeEvidence([opening?.status ?? (sources.length ? 'unreviewed' : 'missing'),
          ...sources.map(s => s.status), ...(issue ? ['missing'] : [])]);
        items.push({ kind: 'opening', accountCode: term.code, amount, sources, adoptedAmount: amount,
          evidenceStatus, evidenceGaps, evidenceIssue: issue });
        continue;
      }
      const v = readVoucher.get(version.id, detail.voucher_id), voucher = voucherIdentity(v), basis = parseTraceJson(v.basis);
      const flow = term.bucket === 'flow' ? readFlowEvidence(db, version.id, detail) : null;
      const flowAccount = term.bucket === 'flow' ? /^(?:operating|investing|financing):(.+)$/.exec(term.code)?.[1] : null;
      const lineNo = detail.line_no ?? flow?.lineNo ?? null;
      const pointer = entryPointer(voucher, lineNo, detail, term, flow);
      const prefix = '/entries/' + (lineNo - 1) + '/';
      const mappings = (basis?.mappings ?? []).filter(m => m.inputPointer === prefix + 'debit' || m.inputPointer === prefix + 'credit');
      const mappedEvidence = mappings.map(mapping => mappingEvidence(mapping, cache));
      const sources = distinctSources([...mappedEvidence.flatMap(evidence => evidence.sources),
        ...(flow?.sources ?? []).map(source => presentedSource(source, cache))]);
      let cashLines;
      if (flow?.cashEntries?.length) {
        const field = flow.direction === 'in' ? 'debit' : 'credit';
        cashLines = flow.cashEntries.map(({ entryId, lineNo, code, amountMinor }) => ({
          entryId, lineNo, code, field, amount: yuan(amountMinor ?? db.prepare(
            'SELECT debit,credit FROM report_trace_entries WHERE snapshot_id=? AND entry_id=?'
          ).get(version.id, entryId)?.[field]),
        }));
      }
      const legacyGroup = cashLines?.length > 1 && !pointer;
      const attribution = flow?.attribution ?? (legacyGroup
        ? yuan(detail.contribution) === flow.original ? 'support_only' : 'unresolved'
        : null);
      const evidenceGaps = attribution === 'unresolved' ? ['cash_line_attribution_unresolved'] : [];
      const allocation = mappings.find(m => m.calculation)?.calculation ?? basis?.derived?.lines?.[lineNo - 1] ?? flow;
      items.push({
        kind: term.bucket === 'flow' ? 'cash_allocation' : 'entry', voucher, entryId: detail.entry_id ?? null,
        lineNo, pointer, accountCode: detail.code ?? flow?.accountCode ?? flowAccount ?? null, amount, sources, evidenceGaps,
        ...(cashLines ? { cashLines, attribution } : {}),
        ...(allocation ? { allocation: { original: allocation.original, adopted: amount, reason: allocation.reason } } : {}),
        ...(options.depth && flow ? { flowCalculation: {
          method: flow.method, basis: flow.basis, operands: flow.operands, internalTransfer: flow.internalTransfer,
          rounding: flow.rounding, remainderPart: flow.remainderPart, remainder: flow.remainder,
          cashLines: cashLines ?? flow.cashLines, counterpartLines: flow.counterpartLines,
          adopted: amount,
        } } : {}),
        evidenceStatus: summarizeEvidence([
          ...mappedEvidence.map(evidence => evidence.status), ...sources.map(s => s.status),
          ...(!sources.length && !basis?.derived || evidenceGaps.length ? ['missing'] : []),
        ]),
      });
    }
    skip = 0;
  }
  const difference = cell.sumMinor == null || cell.reportMinor == null ? null : BigInt(cell.sumMinor) - BigInt(cell.reportMinor);
  const pageGaps = [...new Set(items.flatMap(item => [
    ...(item.evidenceStatus === 'reviewable' ? [] : [item.evidenceStatus]), ...item.evidenceGaps,
    ...(item.amount === null ? ['amount_unknown'] : []),
  ]))];
  const recordedGaps = [...(cell.gaps ?? []), ...(cell.evidenceMissing ? ['missing'] : [])];
  const gaps = [...new Set([...recordedGaps, ...pageGaps])];
  const pageEvidenceStatus = summarizeEvidence(items.map(item => item.evidenceStatus));
  const unchecked = cell.count - items.length;
  const evidenceStatus = summarizeEvidence([
    ...(recordedGaps.length ? ['missing'] : []), pageEvidenceStatus, ...(unchecked ? ['unreviewed'] : []),
  ]);
  const status = difference === null ? 'not_calculable' : difference === 0n ? 'matched' : 'difference';
  const result = {
    ...traceVersionHeader(version), kind: sheet.kind, table: sheet.title ?? STATEMENT_TITLES[sheet.kind],
    form: sheet.form, row: row.id, label: row.label, column: column.key,
    columnLabel: column.label,
    sourcePeriods: cell.sourcePeriods, reportAmount: yuan(cell.reportMinor), sum: yuan(cell.sumMinor), difference: yuan(difference),
    amountStatus: status, evidenceStatus, pageEvidenceStatus, gaps, pageGaps, view,
    items: view === 'gaps' ? items.filter(item => item.evidenceStatus !== 'reviewable' || item.evidenceGaps.length || item.amount === null) : items,
    offset, limit, totalCount: cell.count,
    evidenceCoverage: { recordedMissing: cell.evidenceMissing ?? 0, recheckedOnPage: items.length, unchecked },
    nextOffset: offset + items.length < cell.count && items.length ? offset + items.length : null,
  };
  if (options.depth) {
    const recalculated = options.depth === 'recalculate' ? cell.terms.map(term => replayTraceSlot(db, version.id, term)) : [];
    const complete = !cell.unresolved && recalculated.every(value => value !== null);
    const replay = options.depth === 'recalculate' && complete ? recalculated.reduce((total, amount) => total + amount, 0n) : null;
    result.calculation = {
      rules: cell.rule, formula: '按选定期间和取数方向汇总逐笔金额；各项系数带原表正负号',
      rounding: '账面已按分记录；报表按整数分归集',
      terms: cell.terms.slice(0, 100).map((term, index) => ({
        ...term, amount: yuan(BigInt(term.sign) * BigInt(term.minor)),
        ...(options.depth === 'recalculate' ? { recalculated: yuan(recalculated[index]) } : {}),
      })),
      termCount: cell.terms.length, originalResult: result.reportAmount, recalculated: yuan(replay),
      difference: replay == null || cell.reportMinor == null ? null : formatCents(replay - BigInt(cell.reportMinor)),
    };
  }
  return result;
}

export function readTraceOriginal(db, accountSetId, { originalId, version, open = false }) {
  assertAccountSet(db, accountSetId);
  if (!traceInstalled(db) || !/^[a-f0-9]{64}$/.test(originalId ?? '')) throw traceError('report_trace_original_not_found');
  const snapshot = version !== undefined ? traceVersion(db, accountSetId, { version }) : null;
  if (version !== undefined && !snapshot) throw traceError('report_trace_version_not_found');
  const rows = db.prepare(`SELECT voucher_id,source FROM report_trace_originals
    WHERE account_set_id=? AND snapshot_id=? AND original_id=? ORDER BY voucher_id`).all(accountSetId, snapshot?.id ?? 0, originalId);
  if (!rows.length) throw traceError('report_trace_original_not_found');
  const source = parseTraceJson(rows[0].source);
  if (open) {
    const bytes = loadPinnedOriginal(source);
    if (!bytes) throw traceError('report_trace_original_unavailable');
    return { bytes, fileName: source.fileName, format: source.format };
  }
  return {
    original: presentedSource(source), version: snapshot?.version ?? null,
    openings: rows.some(row => row.voucher_id === 0)
      ? db.prepare(snapshot ? 'SELECT code,basis FROM report_trace_openings WHERE snapshot_id=?' : 'SELECT code,basis FROM report_trace_opening_basis WHERE account_set_id=?')
        .all(snapshot?.id ?? accountSetId).filter(row => parseTraceJson(row.basis)?.sources?.some(source => source.originalId === originalId)).map(row => row.code)
      : [],
    vouchers: rows.filter(row => row.voucher_id > 0).flatMap(row => findVoucher(db, accountSetId, snapshot, { voucherId: row.voucher_id }).map(voucherIdentity)),
  };
}