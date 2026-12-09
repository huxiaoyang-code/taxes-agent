
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { replayDerivedAmount, replayMappedMoney, replayProportionalAllocation } from './report-trace-allocation.mjs';
import { formatCents, storedCents } from './money.mjs';
import { parseImportAmount } from './import-amount.mjs';

export const EVIDENCE_LABELS = Object.freeze({
  reviewable: '可复核', unreviewed: '尚未查完', missing: '缺失', conflict: '冲突',
  original_unavailable: '原版原件当前不可复核',
});
const digest = value => createHash('sha256').update(value).digest('hex');
const within = (root, path) => {
  const part = relative(root, path);
  return Boolean(part && part !== '..' && !part.startsWith('../') && !part.startsWith('..\\') && !isAbsolute(part));
};

export function trustedSourceRootForTrace(db, setId, root, preferEnterpriseFolder = false) {
  if (!root || !isAbsolute(root)) return null;
  const full = resolve(root);
  const count = db.prepare('SELECT COUNT(*) n FROM account_sets').get().n;
  if (count === 1 && !preferEnterpriseFolder) return full;
  const key = db.prepare('SELECT enterprise_key FROM import_enterprise_account_sets WHERE account_set_id=?').get(setId)?.enterprise_key;
  if (!key || basename(key) !== key || key === '.' || key === '..') return count === 1 ? full : null;
  return basename(full) === key ? full : resolve(full, key);
}

export function traceSource(source, root) {
  const { path, fileName, sha256, bytes, format, location, selectedValue, sheet, sheetIndex, row, column, page, region,
    calculation, observation, dependencies, csvSlot, jsonUpload, issue } = source;
  if (source.unavailable) return { unavailable: true, issue, fileName, format, location, sheet, row, column, page, region };
  const knownDigest = /^[a-f0-9]{64}$/.test(sha256 ?? '');
  const validPath = typeof path === 'string' && root && within(root, path) && knownDigest;
  const receivedCsv = path === undefined && knownDigest && format === 'csv' && ['openings','vouchers'].includes(csvSlot);
  const receivedJson = path === undefined && knownDigest && format === 'json' && jsonUpload === true;
  if (!validPath && !receivedCsv && !receivedJson && !calculation) return { location, unavailable: true };
  return {
    ...(validPath || receivedCsv || receivedJson ? { fileName, sha256, bytes, format,
      originalId: digest(JSON.stringify(validPath ? [path, sha256] : [format, csvSlot ?? null, sha256])),
      ...(validPath ? { path } : receivedJson ? { jsonUpload } : { csvSlot }),
    } : {}),
    location, selectedValue, sheet, sheetIndex, row, column, page, region, observation, calculation,
    ...(dependencies?.length ? { dependencies: dependencies.map(item => traceSource(item, root)) } : {}),
  };
}

function originalSources(basis) {
  const collect = source => [source, ...(source.dependencies ?? []).flatMap(collect)];
  return [...(basis?.mappings ?? []), ...(basis?.cashFlowAllocations ?? [])].flatMap(mapping =>
    [...(mapping.sources ?? []), ...(mapping.corroboration ?? [])].flatMap(collect));
}

export function saveTraceVoucherBasis(db, setId, voucherId, capture, { operation, attemptId, stage, sourceRoot, supplemental }) {
  const priorText = db.prepare('SELECT basis FROM report_trace_voucher_basis WHERE account_set_id=? AND voucher_id=?').get(setId, voucherId)?.basis;
  const prior = priorText ? JSON.parse(priorText) : null;
  const root = trustedSourceRootForTrace(db, setId, sourceRoot);
  const keepSources = mapping => {
    const { sources, corroboration, corroboratingSources, calculation, ...rest } = mapping;
    const retained = sources.map(source => traceSource(source, root));
    return { ...rest, sources: retained, corroboration: corroboration?.map(source => traceSource(source, root)),
      calculation: retained.every(source => !source.unavailable) ? calculation : undefined };
  };
  const adopted = capture?.mappings ? {
    mappings: capture.mappings.map(keepSources), rules: capture.rules, method: capture.method,
    ...(capture.origin === 'legacy_csv' ? { origin: capture.origin } : {}),
    cashFlowAllocations: capture.cashFlowAllocations?.map(keepSources),
  } : {};
  const basis = {
    ...adopted, derived: capture?.origin === 'internal_engine' ? capture.rule : null,
    issue: capture?.captureError ?? null,
    recorded: { ...prior?.recorded, [stage]: { operationId: operation?.operationId ?? null, attemptId } },
  };
  if (stage === 'unpost' && prior) {
    Object.assign(basis, prior, { recorded: basis.recorded });
  }
  const retainPrior = stage === 'post' && !basis.mappings && prior?.mappings && !basis.derived;
  if (retainPrior) {
    basis.mappings = prior.mappings;
    basis.rules = prior.rules;
    basis.method = prior.method;
    basis.origin = prior.origin;
    basis.cashFlowAllocations = prior.cashFlowAllocations;
  }
  const uploaded = supplemental?.mappings?.map(keepSources) ?? (stage === 'post' ? prior?.uploadedMappings : null);
  if (uploaded?.length) {
    basis.uploadedMappings = uploaded;
    basis.mappings ??= [];
    for (const mapping of uploaded) {
      const matches = basis.mappings.filter(existing => existing.inputPointer === mapping.inputPointer);
      if (!matches.length) basis.mappings.push(mapping);
      if (matches.length === 1) {
        const existing = matches[0], known = [...existing.sources, ...(existing.corroboration ?? [])];
        existing.corroboration = [...(existing.corroboration ?? []), ...mapping.sources.filter(source =>
          !known.some(item => item.originalId === source.originalId && item.location === source.location))];
      }
    }
  }
  db.prepare(`INSERT INTO report_trace_voucher_basis VALUES(?,?,?)
    ON CONFLICT(account_set_id,voucher_id) DO UPDATE SET basis=excluded.basis`).run(setId, voucherId, JSON.stringify(basis));
  db.prepare('DELETE FROM report_trace_originals WHERE account_set_id=? AND snapshot_id=0 AND voucher_id=?').run(setId, voucherId);
  const link = db.prepare('INSERT OR IGNORE INTO report_trace_originals VALUES(?,0,?,?,?)');
  for (const source of originalSources(basis).filter(source => source.originalId)) {
    link.run(setId, source.originalId, voucherId, JSON.stringify(source));
  }
}

export function captureOpeningTrace(evidence, root, side) {
  const mappings = evidence.mappings.filter(m => ['/debit', '/credit', '/code'].includes(m.inputPointer));
  const amount = mappings.filter(m => m.inputPointer === '/' + side);
  const conflict = mappings.some(m => m.valueMatched === false);
  const amountVerified = amount.some(m => m.valueMatched === true);
  const sources = mappings.flatMap(m => [
    ...m.sources.map(s => ({ ...traceSource(s, root), inputPointer: m.inputPointer, valueMatched: m.valueMatched })),
    ...(m.corroboration ?? []).map(s => ({ ...traceSource(s, root), inputPointer: m.inputPointer, role: 'corroboration' })),
  ]);
  const missing = sources.filter(source => source.unavailable);
  const gaps = [
    ...(conflict ? ['opening_evidence_conflict'] : []),
    ...(!amountVerified && !conflict ? ['opening_amount_evidence_missing'] : []),
    ...(missing.some(source => !source.role) ? ['opening_primary_source_not_captured'] : []),
    ...(missing.some(source => source.role === 'corroboration') ? ['opening_corroboration_not_captured'] : []),
    ...(evidence.issue && !missing.some(source => source.issue === evidence.issue) ? ['opening_evidence_capture_incomplete'] : []),
  ];
  return { side, status: conflict ? 'conflict' : gaps.length ? 'missing' : 'reviewable', amountVerified, gaps, sources, issue: evidence.issue ?? undefined };
}

export function combineOpeningTrace(imported, supplied) {
  if (!imported && !supplied) return undefined;
  // 两路采用独立核对结果，分别保留主据及佐证。绝不按依据份数累计金额。
  const conflict = imported?.status === 'conflict' || supplied?.status === 'conflict';
  const amountVerified = imported?.amountVerified === true || supplied?.amountVerified === true;
  const sources = [], seen = new Map();
  for (const source of [...(imported?.sources ?? []), ...(supplied?.sources ?? [])]) {
    const key = source.originalId && JSON.stringify([source.originalId, source.location, source.inputPointer]);
    const prior = key && seen.get(key);
    if (prior) {
      if (source.valueMatched === false) prior.valueMatched = false;
      if (!source.role) delete prior.role;
    } else {
      const retained = { ...source };
      sources.push(retained);
      if (key) seen.set(key, retained);
    }
  }
  const gaps = [...new Set([...(imported?.gaps ?? []), ...(supplied?.gaps ?? [])])]
    .filter(gap => !amountVerified || gap !== 'opening_amount_evidence_missing');
  const status = conflict ? 'conflict' : gaps.length || !amountVerified ? 'missing' : 'reviewable';
  return { side: imported?.side ?? supplied?.side, status, amountVerified, sources, gaps, issue: supplied?.issue };
}

export function saveTraceOpeningBasis(db, setId, code, capture, operation) {
  if (!capture) {
    db.prepare('DELETE FROM report_trace_opening_basis WHERE account_set_id=? AND code=?').run(setId, code);
    return;
  }
  const link = db.prepare('INSERT OR REPLACE INTO report_trace_originals VALUES(?,0,?,0,?)');
  for (const source of capture.sources.filter(item => item.originalId)) link.run(setId, source.originalId, JSON.stringify(source));
  db.prepare(`INSERT INTO report_trace_opening_basis VALUES(?,?,?)
    ON CONFLICT(account_set_id,code) DO UPDATE SET basis=excluded.basis`)
    .run(setId, code, JSON.stringify({ ...capture, operationId: operation?.operationId ?? null }));
}

export function loadPinnedOriginal(source) {
  try {
    if (!source?.path || !isAbsolute(source.path) || !source.sha256) return null;
    for (let p = source.path; ; p = dirname(p)) {
      if (lstatSync(p).isSymbolicLink()) return null;
      if (dirname(p) === p) break;
    }
    const st = lstatSync(source.path);
    if (!st.isFile() || st.nlink !== 1 || st.size !== source.bytes || st.size > 20 * 1024 * 1024
        || relative(realpathSync(source.path), source.path) !== '') return null;
    const content = readFileSync(source.path);
    return digest(content) === source.sha256 ? content : null;
  } catch { return null; }
}

export function presentedSource(source, cache = new Map()) {
  if (!source) return { location: null, status: 'missing' };
  if (source.unavailable) {
    const { fileName, format, location, sheet, row, column, page, region, inputPointer, role, issue } = source;
    return { fileName, format, location: location ?? null, sheet, row, column, page, region,
      inputPointer, role, issue, status: 'missing' };
  }
  const dependencies = (source.dependencies ?? []).map(item => presentedSource(item, cache));
  if (source.originalId && !cache.has(source.originalId)) cache.set(source.originalId, Boolean(loadPinnedOriginal(source)));
  const status = (source.originalId && !cache.get(source.originalId)) || dependencies.some(item => item.status === 'original_unavailable')
    ? 'original_unavailable' : dependencies.some(item => item.status === 'missing') ? 'missing' : 'reviewable';
  return {
    originalId: source.originalId, fileName: source.fileName, sha256: source.sha256, format: source.format,
    location: source.location, sheet: source.sheet, sheetIndex: source.sheetIndex,
    row: source.row, column: source.column, page: source.page,
    inputPointer: source.inputPointer, valueMatched: source.valueMatched, role: source.role,
    positionId: source.originalId ? digest(JSON.stringify([source.originalId, source.location])) : undefined,
    region: source.region, observation: source.observation, selectedValue: source.selectedValue,
    calculation: source.calculation, dependencies, status,
  };
}

export function summarizeEvidence(statuses) {
  return ['conflict', 'original_unavailable', 'missing', 'unreviewed'].find(status => statuses.includes(status)) ?? 'reviewable';
}

export function mappingEvidence(mapping, cache) {
  const sources = [...mapping.sources, ...(mapping.corroboration ?? [])].map(item => presentedSource(item, cache));
  const status = mapping.valueMatched === false ? 'conflict' : summarizeEvidence(sources.map(s => s.status));
  return { status: status === 'reviewable' && mapping.valueMatched !== true && mapping.transform !== 'selection' ? 'missing' : status, sources };
}

function mappingResult(mapping, actual) {
  if (mapping.sources.some(source => source.unavailable)) return null;
  const operands = mapping.sources.map(source => source.selectedValue);
  const imported = mapping.transform === 'import-amount' ? parseImportAmount(operands[0]) : null;
  const replay = imported?.ok ? { result: formatCents(storedCents(imported.value)), operands: operands.map(String),
    formula: '按旧账金额格式读入后取整分', rounding: 'ROUND_HALF_UP' }
    : mapping.transform === 'proportional-allocation' ? (mapping.calculation && replayProportionalAllocation(operands, mapping.allocation))
    : replayMappedMoney(mapping.transform, operands);
  if (!replay) return null;
  return { ...replay, originalResult: actual,
    difference: actual == null ? null : formatCents(storedCents(replay.result) - storedCents(actual)) };
}

export function activeVoucherSide(entry) {
  return entry.debit === null || entry.credit === null ? null
    : entry.debit !== '0.00' && entry.credit === '0.00' ? 'debit'
    : entry.credit !== '0.00' && entry.debit === '0.00' ? 'credit' : null;
}
export function describeVoucherField({ voucher, entry, field, value, basis, deep, cache, auxiliaryBasis }) {
  const activeSide = activeVoucherSide(entry);
  const entryFields = { account_code: 'code', account_name: 'code', amount: activeSide, direction: activeSide };
  const leaf = Object.hasOwn(entryFields, field) ? entryFields[field] : field;
  const pointer = ['voucher_date', 'word', 'number', 'period', 'status', 'kind', 'voucher_summary', 'created_at'].includes(field)
    ? '/' + (field === 'voucher_summary' ? 'summary' : field)
    : leaf && '/entries/' + (entry.lineNo - 1) + '/' + leaf;
  const mappings = basis?.mappings?.filter(mapping => mapping.inputPointer === pointer) ?? [];
  const recorded = field === 'status' ? basis?.recorded?.[voucher.status === 'posted' ? 'post' : 'unpost'] ?? basis?.recorded?.create
    : basis?.recorded?.correction ?? basis?.recorded?.create;
  const unit = ['debit', 'credit', 'amount'].includes(field) ? 'CNY' : null;
  const fixed = {
    line_no: '按实际凭证分录顺序编号',
    entry_id: '由账库分录记录分配',
    number: '采用制证凭证字号',
    status: '取该版实际凭证状态',
    created_at: '取制证操作时间',
    kind: '取实际凭证业务类型',
    period: '取制证操作的会计期间',
  };
  const derivedLine = basis?.derived?.lines?.[entry.lineNo - 1];
  // 旧版本未显式保存方向，使用同一冻结分录的唯一非零方向。
  const direction = derivedLine?.direction ?? activeSide;
  const derivedAmount = unit && value != null && derivedLine && direction === activeSide ? derivedLine : null;
  const inactiveField = derivedAmount && leaf !== direction;
  const derivedDirection = field === 'direction' && derivedLine && direction === activeSide && direction;
  const mapped = mappings.length === 1 ? mappings[0] : null;
  const coverage = mapped ? mappingEvidence(mapped, cache) : { status: mappings.length > 1 ? 'conflict' : 'missing', sources: [] };
  const systemReason = (derivedAmount || derivedDirection ? basis.derived.source : null)
    ?? (basis?.derived && field === 'voucher_date' ? basis.derived.dateRule : null) ?? fixed[field] ?? null;
  const reason = mapped?.reason ?? (field === 'auxiliary' ? auxiliaryBasis?.reason : null) ?? systemReason;
  const structural = Boolean(fixed[field] && recorded) || Boolean(derivedAmount || derivedDirection)
    || Boolean(basis?.derived && field === 'voucher_date') || Boolean(field === 'auxiliary' && auxiliaryBasis?.reason);
  const status = structural ? 'reviewable' : coverage.status;
  const sourceType = field === 'auxiliary' ? 'auxiliary_operation'
    : derivedAmount || derivedDirection || basis?.derived && field === 'voucher_date' ? 'derived'
    : mapped?.transform === 'selection' ? 'recorded_judgment'
    : ['identity', 'import-amount'].includes(mapped?.transform) ? 'original_value'
    : mapped ? 'derived' : fixed[field] ? 'system_operation' : 'voucher_input';
  const actualAmount = entry?.[leaf];
  const computation = derivedAmount && deep === 'recalculate'
    ? inactiveField ? { result: '0.00' } : replayDerivedAmount(derivedAmount)
    : mapped && unit && deep === 'recalculate' ? mappingResult(mapped, actualAmount) : null;
  const derivedCalculation = derivedAmount ? {
    ...(inactiveField ? { rule: derivedAmount.rule, formula: '该方向未记入派生金额，取零' } : derivedAmount),
    direction, field, originalResult: value, ...computation,
    difference: computation?.result == null ? null : formatCents(storedCents(computation.result) - storedCents(value)),
  } : null;
  const selectionAmount = mapped?.transform === 'selection' && leaf === 'code' && activeSide
    ? basis.mappings.find(m => m.inputPointer === '/entries/' + (entry.lineNo - 1) + '/' + activeSide
        && m.transform === 'proportional-allocation' && m.valueMatched === true)
    : null;
  return {
    field, value, unit, status, sourceType, reason, systemReason, sources: coverage.sources, inputPointer: pointer,
    ...(mapped ? { valueMatched: mapped.valueMatched, transform: mapped.transform } : {}),
    operation: field === 'auxiliary' ? auxiliaryBasis?.operation ?? null : recorded ?? null,
    gaps: [...(status !== 'reviewable' ? [status] : []), ...(!reason && ['summary', 'voucher_summary', 'account_code','code','account_name'].includes(field) ? ['historical_reason_missing'] : [])],
    ...(mapped?.calculation && !deep ? { allocation: { original: mapped.calculation.original, adopted: mapped.calculation.result } } : {}),
    ...(derivedAmount && !inactiveField && !deep ? { allocation: { original: derivedAmount.original, adopted: value } } : {}),
    ...(deep ? {
      method: basis?.method ?? basis?.derived?.code ?? null,
      rules: basis?.rules ?? [],
      ...(selectionAmount?.calculation ? { selectionAmount: {
        inputPointer: selectionAmount.inputPointer,
        calculation: selectionAmount.calculation,
        sources: mappingEvidence(selectionAmount, cache).sources,
      } } : {}),
      calculation: derivedCalculation ?? computation ?? (mapped ? { formula: '取凭证实际采用的字段', originalResult: value } : null),
    } : {}),
  };
}