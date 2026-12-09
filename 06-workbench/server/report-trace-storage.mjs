
import { randomUUID } from 'node:crypto';
import { formatCents, storedCents } from './money.mjs';
import { configureReportTraceTotals, installReportTrace, traceInstalled } from './report-trace-schema.mjs';
export { traceInstalled };

export const STATEMENT_TITLES = Object.freeze({
  'balance-sheet': '资产负债表',
  'income-statement': '利润表',
  'cash-flow-statement': '现金流量表',
});
export const STATEMENT_KINDS = Object.keys(STATEMENT_TITLES);
export const DEFAULT_TRACE_PAGE = 25;
export const traceError = code => Object.assign(new Error(code), { code });
export const yuan = minor => minor == null ? null : formatCents(BigInt(minor));
export const minor = amount => amount == null ? null : storedCents(amount).toString();
export const parseTraceJson = value => value == null ? null : JSON.parse(value);

const axisSql = { net: '(debit-credit)', debit: 'debit', credit: 'credit', cash: 'amount' };
const month = /^\d{4}-(0[1-9]|1[0-2])$/;
export const traceMonth = value => typeof value === 'string' && month.test(value) && !value.startsWith('0000-');
export const hasAuxiliary = db => Boolean(db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='aux_allocations'").get());

export function auxiliaryRowsSql(where) {
  return `SELECT a.entry_id, json_group_array(json_object(
    'project', CASE WHEN p.id IS NULL THEN NULL ELSE json_object('id',p.id,'code',p.code,'name',p.name) END,
    'department', CASE WHEN d.id IS NULL THEN NULL ELSE json_object('id',d.id,'code',d.code,'name',d.name) END,
    'party', CASE WHEN c.id IS NULL THEN NULL ELSE json_object('id',c.id,'code',c.code,'name',c.name) END,
    'debitMinor', CAST(a.debit_cents AS TEXT),'creditMinor',CAST(a.credit_cents AS TEXT)
  ) ORDER BY a.id) AS allocations
    FROM aux_allocations a
    LEFT JOIN aux_entities p ON p.id=a.project_id AND p.account_set_id=a.account_set_id
    LEFT JOIN aux_entities d ON d.id=a.department_id AND d.account_set_id=a.account_set_id
    LEFT JOIN aux_entities c ON c.id=a.party_id AND c.account_set_id=a.account_set_id
    WHERE ${where} GROUP BY a.entry_id`;
}

export function withReportTraceTransaction(db, fn) {
  db.exec('SAVEPOINT report_trace_capture');
  try {
    const result = fn();
    db.exec('RELEASE report_trace_capture');
    return result;
  } catch (error) {
    db.exec('ROLLBACK TO report_trace_capture; RELEASE report_trace_capture');
    throw error;
  }
}

// 与原报表同一事务。账套原始数据和源文件取值均冻结，旧账上未登记的依据仍为空。
export function captureTraceJournal(db, accountSetId, edition, period, version = randomUUID()) {
  installReportTrace(db);
  const createdAt = new Date().toISOString();
  const id = Number(db.prepare('INSERT INTO report_trace_versions(version,account_set_id,edition,period,created_at) VALUES(?,?,?,?,?)')
    .run(version, accountSetId, edition, period, createdAt).lastInsertRowid);
  db.prepare(`INSERT INTO report_trace_vouchers
    SELECT ?,v.id,v.period,v.voucher_date,v.word,v.number,v.summary,v.status,v.kind,v.created_at,b.basis
    FROM vouchers v LEFT JOIN report_trace_voucher_basis b ON b.account_set_id=v.account_set_id AND b.voucher_id=v.id
    WHERE v.account_set_id=? AND v.period<=?`).run(id, accountSetId, period);
  db.prepare(`INSERT INTO report_trace_entries(snapshot_id,entry_id,voucher_id,line_no,code,period,bucket,debit,credit,summary)
    SELECT v.snapshot_id,e.id,v.voucher_id,e.line_no,e.code,v.period,
      CASE WHEN v.status<>'posted' THEN 'unposted' WHEN v.kind='carryforward' THEN 'carryforward' ELSE 'posted' END,
      report_trace_cents(e.debit),report_trace_cents(e.credit),e.summary
    FROM report_trace_vouchers v JOIN voucher_entries e ON e.voucher_id=v.voucher_id WHERE v.snapshot_id=?`).run(id);
  if (hasAuxiliary(db)) {
    db.prepare(`UPDATE report_trace_entries AS target SET auxiliary=scope.allocations
      FROM (${auxiliaryRowsSql('a.account_set_id=? AND a.entry_id IS NOT NULL')}) scope
      WHERE target.snapshot_id=? AND target.entry_id=scope.entry_id`).run(accountSetId, id);
    db.prepare(`UPDATE report_trace_entries AS target SET auxiliary_basis=b.basis
      FROM report_trace_auxiliary_basis b WHERE b.account_set_id=? AND target.snapshot_id=? AND b.entry_id=target.entry_id`)
      .run(accountSetId, id);
  }
  db.prepare(`INSERT INTO report_trace_openings
    SELECT ?,o.code,report_trace_cents(o.debit),report_trace_cents(o.credit),b.basis
    FROM opening_balances o LEFT JOIN report_trace_opening_basis b ON b.account_set_id=o.account_set_id AND b.code=o.code
    WHERE o.account_set_id=?`).run(id, accountSetId);
  db.prepare('INSERT INTO report_trace_accounts SELECT ?,code,name FROM accounts WHERE account_set_id=?').run(id, accountSetId);
  db.prepare(`INSERT INTO report_trace_originals
    SELECT o.account_set_id,?,o.original_id,o.voucher_id,o.source
    FROM report_trace_originals o LEFT JOIN report_trace_vouchers v ON v.snapshot_id=? AND v.voucher_id=o.voucher_id
    WHERE o.account_set_id=? AND o.snapshot_id=0 AND (o.voucher_id=0 OR v.voucher_id IS NOT NULL)`).run(id, id, accountSetId);
  return { id, version, accountSetId, period, edition, createdAt };
}

export function traceFlowRecorder(db, id) {
  const insert = db.prepare(`INSERT INTO report_trace_flows(snapshot_id,row_key,period,voucher_id,entry_id,amount,basis)
    VALUES(?,?,?,?,?,?,?)`);
  return (rowKey, period, { voucherId, entryId, amount, basis }) =>
    insert.run(id, rowKey, period, voucherId, entryId ?? null, amount, basis ? JSON.stringify(basis) : null);
}

function statSql(axes, missing) {
  return axes.flatMap(axis => {
    const expr = axisSql[axis];
    return [
      `COUNT(*) FILTER(WHERE ${expr}<>0 OR ${expr} IS NULL) ${axis}_count`,
      `COUNT(*) FILTER(WHERE ${expr} IS NULL) ${axis}_unknown`,
      `report_trace_sum(${expr}) ${axis}_minor`,
      ...(missing ? [`COUNT(*) FILTER(WHERE (${expr}<>0 OR ${expr} IS NULL) AND (${missing})) ${axis}_missing`] : []),
    ];
  }).join(',');
}

function slotTotals(db, id) {
  configureReportTraceTotals(db);
  const axes = ['net', 'debit', 'credit'];
  const entries = db.prepare(`SELECT e.code,e.period,e.bucket,${statSql(axes, 'v.basis IS NULL')}
    FROM report_trace_entries e JOIN report_trace_vouchers v ON v.snapshot_id=e.snapshot_id AND v.voucher_id=e.voucher_id
    WHERE e.snapshot_id=? AND e.bucket<>'unposted' GROUP BY e.code,e.period,e.bucket`).all(id);
  const openings = db.prepare(`SELECT code,'opening' bucket,'' period,${statSql(axes, "basis IS NULL OR json_array_length(basis,'$.sources')=0 OR json_extract(basis,'$.status')='missing'")}
    FROM report_trace_openings WHERE snapshot_id=? GROUP BY code`).all(id);
  const flows = db.prepare(`SELECT row_key code,period,'flow' bucket,${statSql(['cash'])}
    FROM report_trace_flows WHERE snapshot_id=? GROUP BY row_key,period`).all(id);
  return [...openings, ...entries, ...flows];
}

function planTerms(ranges, slots) {
  const terms = [];
  for (const slot of slots) {
    const selected = new Map();
    for (const range of ranges) {
      if (slot.bucket === 'opening' ? !range.opening
        : slot.period < range.from || slot.period > range.to || (range.excludeCarry && slot.bucket === 'carryforward')) continue;
      if ((slot.bucket === 'flow') !== (range.axis === 'cash')) continue;
      const weight = Object.hasOwn(range.accounts, slot.code) ? range.accounts[slot.code] : 0;
      if (weight) selected.set(range.axis, (selected.get(range.axis) ?? 0) + weight);
    }
    for (const [axis, sign] of selected) {
      const count = slot[axis + '_count'];
      if (!sign || !count) continue;
      terms.push({
        code: slot.code, period: slot.period, bucket: slot.bucket, axis, sign, count,
        unknown: slot[axis + '_unknown'], minor: slot[axis + '_minor'], evidenceMissing: slot[axis + '_missing'] ?? 0,
      });
    }
  }
  return terms;
}

export function finalizeTraceVersion(db, id, sheets) {
  const slots = slotTotals(db, id);
  const result = sheets.map(sheet => ({
    ...sheet,
    rows: sheet.rows.map(row => ({
      ...row,
      cells: Object.fromEntries(Object.entries(row.cells).map(([column, cell]) => {
        const { ranges, ...definition } = cell;
        const terms = planTerms(ranges, slots);
        const count = terms.reduce((n, term) => n + term.count, 0);
        const unknown = terms.some(term => term.unknown) || cell.unresolved === true;
        const total = terms.reduce((n, term) => n + BigInt(term.minor) * BigInt(term.sign), 0n);
        return [column, { ...definition, ranges, terms, count,
          evidenceMissing: terms.reduce((n, term) => n + term.evidenceMissing, 0), sumMinor: unknown ? null : total.toString() }];
      })),
    })),
  }));
  db.prepare('UPDATE report_trace_versions SET reports=? WHERE id=? AND reports IS NULL').run(JSON.stringify(result), id);
}

export function traceVersion(db, accountSetId, { version, edition, period, kind } = {}) {
  if (!traceInstalled(db)) return null;
  if (version !== undefined) {
    return db.prepare(`SELECT * FROM report_trace_versions WHERE account_set_id=? AND version=? AND reports IS NOT NULL
      AND (edition=? OR ? IS NULL) AND (period=? OR ? IS NULL)`)
      .get(accountSetId, version, edition ?? null, edition ?? null, period ?? null, period ?? null) ?? null;
  }
  if (!traceMonth(period)) throw traceError('report_trace_period_invalid');
  const candidates = db.prepare(`SELECT * FROM report_trace_versions
    WHERE account_set_id=? AND edition=? AND period=? AND reports IS NOT NULL ORDER BY id DESC`).iterate(accountSetId, edition ?? 'monthly', period);
  for (const record of candidates) {
    if (!kind || JSON.parse(record.reports).some(sheet => sheet.kind === kind)) return record;
  }
  return null;
}

export function traceVersionHeader(record) {
  return { version: record.version, edition: record.edition, period: record.period,
    accountSetId: record.account_set_id, generatedAt: record.created_at };
}

export function traceVersions(db, accountSetId, { period, edition, kind }) {
  if (!traceMonth(period)) throw traceError('report_trace_period_invalid');
  if (!traceInstalled(db)) return [];
  const result = [];
  for (const record of db.prepare(`SELECT * FROM report_trace_versions
    WHERE account_set_id=? AND edition=? AND period=? AND reports IS NOT NULL ORDER BY id DESC`).iterate(accountSetId, edition ?? 'monthly', period)) {
    if (!kind || JSON.parse(record.reports).some(sheet => sheet.kind === kind)) result.push(traceVersionHeader(record));
    if (result.length >= 100) break;
  }
  return result;
}

export function traceGrid(record) {
  return {
    ...traceVersionHeader(record),
    sheets: JSON.parse(record.reports).map(sheet => ({
      kind: sheet.kind, title: sheet.title, columns: sheet.columns, form: sheet.form,
      rows: sheet.rows.map(row => ({
        id: row.id, label: row.label,
        cells: Object.fromEntries(Object.entries(row.cells).map(([key, c]) => [key, yuan(c.reportMinor)])),
      })),
    })),
  };
}

function slotRows(term) {
  const expr = axisSql[term.axis];
  if (term.bucket === 'opening') {
    return { source: 'report_trace_openings', where: 'snapshot_id=? AND code=?', args: [term.code],
      expr, columns: 'code,basis', order: 'code' };
  }
  if (term.bucket === 'flow') {
    return { source: 'report_trace_flows', where: 'snapshot_id=? AND row_key=? AND period=?',
      args: [term.code, term.period], expr, columns: 'id,voucher_id,entry_id,basis', order: 'id' };
  }
  return { source: 'report_trace_entries', where: 'snapshot_id=? AND code=? AND period=? AND bucket=?',
    args: [term.code, term.period, term.bucket], expr, columns: 'entry_id,voucher_id,line_no,code', order: 'entry_id' };
}

export function traceSlotPage(db, id, term, offset, limit) {
  const { source, where, args, expr, columns, order } = slotRows(term);
  return db.prepare(`SELECT ${columns},CAST(${expr} AS TEXT) contribution FROM ${source}
    WHERE ${where} AND (${expr}<>0 OR ${expr} IS NULL) ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(id, ...args, limit, offset);
}

export function replayTraceSlot(db, id, term) {
  configureReportTraceTotals(db);
  const { source, where, args, expr } = slotRows(term);
  const row = db.prepare(`SELECT report_trace_sum(${expr}) total,
    COUNT(*) FILTER (WHERE ${expr} IS NULL) unknown FROM ${source} WHERE ${where}`).get(id, ...args);
  return row.unknown ? null : BigInt(term.sign) * BigInt(row.total);
}