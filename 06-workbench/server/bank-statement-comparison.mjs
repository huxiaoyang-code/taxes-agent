import { auditCanonicalDigest, auditResultDigest } from './local-audit.mjs';
import { readAuditDatabasePath } from './local-audit-storage.mjs';
import { isRestoreUuid, plainRestorePath, restorePathKey } from './local-restore-control.mjs';
import { BANK_CSV_LIMITS } from './bank-import.mjs';
import { statementAccountDigest } from './bank-statement-account.mjs';
import { statementBatchRows } from './bank-statement-replay.mjs';
import { bankError, findBatchByFile, findTransactionByRefId, getBatch, getTransaction } from './bank-storage.mjs';

const digestPattern = /^[a-f0-9]{64}$/;
const tabularFormats = new Set(['xls', 'xlsx', 'csv']);
const visualFormats = new Set(['pdf', 'png', 'jpg', 'jpeg']);
const finalStates = new Set(['completed', 'pending_review']);
const positiveIndex = value => Number.isSafeInteger(value) && value > 0;
const amountFields = new Set(['debit', 'credit', 'amount', 'balance']);

// 企业可把完整账号用作银行账户标识、来源别名、文件名或摘要。只对展示副本遮蔽它，原始定位和业务哈希照常核对。
export function redactStatementDisplay(value, registeredAccountNo) {
  const digits = String(registeredAccountNo ?? '').normalize('NFKC').trim().replace(/[ \u2010-]/gu, '');
  if (!/^\d{8,34}$/u.test(digits)) return structuredClone(value);
  const pattern = [...digits].map(d => '[' + d + String.fromCharCode(0xff10 + Number(d)) + ']').join('[\\s‐‑－-]*');
  const account = new RegExp(pattern, 'gu'), masked = '****' + digits.slice(-4);
  function display(item, key) {
    if (Array.isArray(item)) return item.map(entry => display(entry, key));
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([name, entry]) => [name, display(entry, name)]));
    if (typeof item !== 'string' || /(?:digest|sha256|fingerprint)$/iu.test(key) ||
        ['date', 'period', 'accountSetStartPeriod', 'observed', 'confirmed'].includes(key)) return item;
    return item.replace(account, masked);
  }
  return display(value, '');
}

function verifiedAmountEvidence(entries) {
  const invalid = () => bankError('bank_statement_location_invalid', '原件行的金额核验记录无效');
  if (!Array.isArray(entries) || entries.length > amountFields.size) throw invalid();
  const fields = new Set();
  return entries.map(entry => {
    const {field, observed, confirmed} = entry ?? {};
    if (!amountFields.has(field) || fields.has(field) ||
        typeof observed !== 'string' || observed.length > 32 || !/^[+-]?\d+(?:(?:[ \u00a0\u202f]+|,)\d+)*(?:\.\d*)?$/.test(observed) ||
        typeof confirmed !== 'string' || confirmed.length > 32 || !/^[+-]?\d+\.\d{2}$/.test(confirmed)) throw invalid();
    fields.add(field);
    return {field, observed, confirmed};
  });
}

function sourceLocation(location, excel, allowPrintSection = false) {
  if (excel && typeof location?.sheet === 'string' && location.sheet.trim() &&
      location.sheet.length <= 128) {
    const {sheet, row, section, variant} = location;
    if (section === undefined && variant === undefined && positiveIndex(row)) return {sheet, row};
    if (allowPrintSection && row === undefined && section === 'sheetName' && variant === undefined) return {sheet, section};
    if (allowPrintSection && row === undefined && ['printHeader', 'printFooter'].includes(section) &&
        ['odd', 'even', 'first', 'all'].includes(variant)) return {sheet, section, variant};
  }
  if (!excel && positiveIndex(location?.page) && positiveIndex(location.line)) {
    const {page, line, bbox, unit, ocr, verifiedAmounts} = location;
    if (bbox !== undefined && !(Array.isArray(bbox) && bbox.length === 4 && bbox.every(Number.isFinite) &&
        bbox[0] <= bbox[2] && bbox[1] <= bbox[3])) {
      throw bankError('bank_statement_location_invalid', '原件行的坐标无效');
    }
    if ((unit !== undefined && !['pt', 'px'].includes(unit)) || (ocr !== undefined && typeof ocr !== 'boolean')) {
      throw bankError('bank_statement_location_invalid', '原件行的位置单位或识别标记无效');
    }
    return {page, line, ...(bbox !== undefined && {bbox}), ...(unit !== undefined && {unit}), ...(ocr !== undefined && {ocr}),
      ...(verifiedAmounts !== undefined && {verifiedAmounts: verifiedAmountEvidence(verifiedAmounts)})};
  }
  throw bankError('bank_statement_location_invalid', '每笔流水都需要原工作表和行号，或原页和行号');
}

function rowKey(location) {
  return JSON.stringify(location.sheet === undefined ? [location.page, location.line] : [location.sheet, location.row]);
}

function originOf(statement) {
  const {format, sha256, locations, accountNumbers, unitLocation} = statement ?? {};
  const excel = tabularFormats.has(format);
  if (!(excel || visualFormats.has(format)) || !digestPattern.test(sha256) ||
      !Array.isArray(locations) || locations.length > BANK_CSV_LIMITS.maxRows) {
    throw bankError('bank_statement_origin_invalid', '请使用本机读取的受支持银行原件和逐行定位');
  }
  const checked = locations.map(location => sourceLocation(location, excel));
  if (new Set(checked.map(rowKey)).size !== checked.length) {
    throw bankError('bank_statement_location_invalid', '同一原件行被提取了多次');
  }
  const origin = {format, sha256, locations: checked};
  if (unitLocation !== undefined) origin.unitLocation = sourceLocation(unitLocation, excel, true);
  if (accountNumbers !== undefined) {
    if (!Array.isArray(accountNumbers) || accountNumbers.length > BANK_CSV_LIMITS.maxRows) {
      throw bankError('bank_statement_origin_invalid', '原件的本方账号核验记录无效');
    }
    const accounts = new Map();
    for (const entry of accountNumbers) {
      if (typeof entry?.digest !== 'string' || !digestPattern.test(entry.digest)) {
        throw bankError('bank_statement_origin_invalid', '原件的本方账号核验记录无效');
      }
      const location = sourceLocation(entry.location, excel, true);
      if (!accounts.has(entry.digest)) accounts.set(entry.digest, {digest: entry.digest, location});
    }
    if (accounts.size) origin.accountNumbers = [...accounts.values()];
  }
  return origin;
}

// 原件声明先与实库核对。人工只能补齐缺失的项目，不能代替原件声明，也不能给账库补登记。
function checkStatementOrigin(origin, supplied, registeredAccountNo) {
  const errors = [], requiredChecks = [], operatorChecks = {};
  const registered = statementAccountDigest(registeredAccountNo);
  const accounts = origin.accountNumbers ?? [];
  if (supplied !== undefined && (!supplied || typeof supplied !== 'object' || Array.isArray(supplied) ||
      Object.keys(supplied).some(key => !['bankAccountDigest', 'yuanUnit'].includes(key)))) {
    return {errors: [{code: 'statement_operator_checks_invalid'}], requiredChecks, operatorChecks};
  }
  const provided = supplied ?? {};
  const hasAccount = Object.hasOwn(provided, 'bankAccountDigest');
  const hasUnit = Object.hasOwn(provided, 'yuanUnit');
  for (const entry of accounts) {
    if (entry.digest !== registered) errors.push({code: registered ? 'statement_bank_account_mismatch' : 'statement_bank_account_unverified',
      location: entry.location});
  }
  if (accounts.length && hasAccount) errors.push({code: 'statement_operator_check_override', field: 'bankAccount'});
  if (!accounts.length) {
    if (!registered) errors.push({code: 'statement_bank_account_unverified'});
    else if (!hasAccount) requiredChecks.push('bankAccount');
    else if (typeof provided.bankAccountDigest !== 'string' || !digestPattern.test(provided.bankAccountDigest)) {
      errors.push({code: 'statement_operator_checks_invalid', field: 'bankAccount'});
    } else if (provided.bankAccountDigest !== registered) errors.push({code: 'statement_bank_account_mismatch', field: 'bankAccount'});
    else operatorChecks.bankAccountDigest = provided.bankAccountDigest;
  }
  if (origin.unitLocation) {
    if (hasUnit) errors.push({code: 'statement_operator_check_override', field: 'yuanUnit'});
  } else if (!hasUnit) requiredChecks.push('yuanUnit');
  else if (provided.yuanUnit !== 'CNY') errors.push({code: 'statement_currency_or_unit_unsupported', field: 'yuanUnit'});
  else operatorChecks.yuanUnit = 'CNY';
  return {errors, requiredChecks, operatorChecks};
}

// 两份由复制得到的库可以有相同的企业、账套号甚至实例号。确认同时绑定实际打开的物理文件。
function bookIdentity(db, scope) {
  const {path, dev, ino} = plainRestorePath(readAuditDatabasePath(db));
  const unbound = () => bankError('bank_statement_target_unbound', '请先核实并绑定本账套的企业与数据库实例，再预检银行原件');
  try {
    const instances = db.prepare('SELECT instance_id FROM audit_database_instances WHERE is_active=1').all();
    const binding = db.prepare(`SELECT e.enterprise_key, a.created_at AS account_set_created,
        b.created_at AS bank_account_created, b.bank_account_no
      FROM import_enterprise_account_sets e JOIN account_sets a ON a.id=e.account_set_id
      JOIN bank_accounts b ON b.account_set_id=a.id WHERE a.id=? AND b.bank_account_id=?`).all(scope.accountSetId, scope.bankAccountId);
    if (instances.length !== 1 || !isRestoreUuid(instances[0].instance_id) || binding.length !== 1 || !binding[0].enterprise_key) throw unbound();
    return {identity: [restorePathKey(path), dev, ino, instances[0].instance_id, binding[0], scope],
      registeredAccountNo: binding[0].bank_account_no};
  } catch (error) {
    // 老库可能已有银行组件，仍没有当前企业映射或实例登记；预检不给它补建表。
    if (error.errcode === 1) throw unbound();
    throw error;
  }
}

function completedBatchSource(batch) {
  try {
    const source = JSON.parse(batch.result_json).statement;
    if (!source) return null;
    if (!Array.isArray(source.locations) || !digestPattern.test(source.confirmDigest) || !digestPattern.test(source.inputDigest)) throw Error();
    return source;
  }
  catch { throw bankError('bank_statement_receipt_invalid', '已完成批次的来源记录无法读取'); }
}

// 判为同一笔时保留原流水，后来取得的银行流水号随原件行与实际流水的关联读回。
function resolvedReferences(db, accountSetId, bankAccountId, sourceId) {
  return db.prepare(`SELECT json_extract(p.value, '$.refId') AS bank_ref_id,
      a.resolved_transaction_id AS id, a.content_fingerprint
    FROM bank_ambiguities a JOIN bank_batches b ON a.account_set_id=b.account_set_id
      AND a.bank_account_id=b.bank_account_id AND a.batch_id=b.batch_id
    JOIN json_each(CASE WHEN json_valid(b.result_json) THEN b.result_json END, '$.statement.pendingRows') p
      ON a.row_index=CAST(p.key AS INTEGER)
    WHERE b.account_set_id=? AND b.bank_account_id=? AND b.source_id=? AND a.source_id=b.source_id
      AND a.status='resolved_same' AND json_extract(p.value, '$.refId') IS NOT NULL`)
    .iterate(accountSetId, bankAccountId, sourceId);
}

function rememberReference(references, stored) {
  if (!references.has(stored.bank_ref_id)) return;
  const prior = references.get(stored.bank_ref_id);
  if (prior && (prior.id !== stored.id || prior.content_fingerprint !== stored.content_fingerprint)) prior.conflict = true;
  else if (!prior) references.set(stored.bank_ref_id, stored);
}

export function statementReferenceIndex(db, {accountSetId, bankAccountId, sourceId}, rows) {
  const references = new Map();
  for (const row of rows) if (row.refId) references.set(row.refId, null);
  const numberedByReview = new Set();
  if (references.size) {
    for (const claim of resolvedReferences(db, accountSetId, bankAccountId, sourceId)) {
      numberedByReview.add(claim.id);
      rememberReference(references, claim);
    }
  }
  return {references, numberedByReview};
}

// 旧 CSV 后来带来同一稳定号时，沿用人工裁定的原行指纹；原流水的摘要、余额和无号状态保持原样。
export function findBankImportReference(db, scope, claim) {
  const direct = findTransactionByRefId(db, scope);
  if (!claim) return direct;
  const target = direct ?? getTransaction(db, {...scope, transactionId: claim.id});
  if (claim.conflict || !target || target.id !== claim.id || (direct && direct.content_fingerprint !== claim.content_fingerprint)) {
    throw bankError('bank_statement_reference_bound', '该银行流水号与已保存的人工判定不一致，请核对原件');
  }
  return {...target, content_fingerprint: claim.content_fingerprint};
}

// 新原件将歧义表没有的稳定号和余额保存在同一事务的批次回执。判定前以原行指纹复核字段。
export function statementAmbiguityFields(db, ambiguity) {
  const batch = getBatch(db, {accountSetId: ambiguity.account_set_id, bankAccountId: ambiguity.bank_account_id, batchId: ambiguity.batch_id});
  const source = completedBatchSource(batch);
  if (!source) return null;
  const item = source.pendingRows?.[ambiguity.row_index];
  if (!item || auditCanonicalDigest({v: batch.normalization_version, refId: item.refId, date: ambiguity.txn_date,
    period: ambiguity.period, direction: ambiguity.direction, amountCents: ambiguity.amount_cents, summary: ambiguity.summary,
    currency: ambiguity.currency, balanceCents: item.balanceCents}) !== ambiguity.content_fingerprint) {
    throw bankError('bank_statement_receipt_invalid', '待判定来源字段与原流水指纹不符');
  }
  return item;
}

export function verifyStatementResolution(db, ambiguity, fields, target) {
  if (!fields) return;
  if (target && (target.txn_date !== ambiguity.txn_date || target.direction !== ambiguity.direction ||
      target.amount_cents !== ambiguity.amount_cents || (fields.refId && target.bank_ref_id && target.bank_ref_id !== fields.refId))) {
    throw bankError('bank_statement_candidate_mismatch', '所选流水与原件的日期、方向、金额或银行流水号不符');
  }
  if (!fields.refId) return;
  const {account_set_id: accountSetId, bank_account_id: bankAccountId, source_id: sourceId} = ambiguity;
  const registered = findTransactionByRefId(db, {accountSetId, bankAccountId, sourceId, bankRefId: fields.refId});
  const conflict = () => bankError('bank_statement_reference_bound', '该银行流水号已关联其他流水，请核对原件和已保存的判定');
  if (registered && registered.id !== target?.id) throw conflict();
  for (const claim of resolvedReferences(db, accountSetId, bankAccountId, sourceId)) {
    if ((claim.bank_ref_id === fields.refId && claim.id !== target?.id) ||
        (claim.id === target?.id && claim.bank_ref_id !== fields.refId)) throw conflict();
  }
}

// 同一批次只能回放同一份解释。相同文件重选互不重叠的工作表可分次办理，
// 同一原行已经提交后换映射重读则需会计核对，不能再当作新流水。
function findPrevious(db, options, origin, mappingFingerprint) {
  const {accountSetId, bankAccountId, sourceId, period} = options;
  const batch = getBatch(db, options);
  if (batch && batch.status !== 'failed') {
    if (!finalStates.has(batch.status) || batch.source_id !== sourceId || batch.period !== period ||
        batch.content_sha256 !== origin.sha256 || batch.mapping_fingerprint !== mappingFingerprint) {
      return {error: 'batch_content_conflict'};
    }
    return {batch, sameBatch: true};
  }
  const same = findBatchByFile(db, {...options, contentSha256: origin.sha256, mappingFingerprint});
  if (same) return {batch: same};
  // PDF / 照片总是整份读取；Excel 可明确选择不同工作表。
  const sheets = new Set(origin.locations.map(location => location.sheet));
  const previous = db.prepare(`SELECT result_json FROM bank_batches
    WHERE account_set_id=? AND bank_account_id=? AND source_id=? AND content_sha256=?
      AND status IN ('completed','pending_review')`);
  for (const prior of previous.iterate(accountSetId, bankAccountId, sourceId, origin.sha256)) {
    if (completedBatchSource(prior)?.locations.some(location => sheets.has(location.sheet))) {
      return {error: 'bank_statement_interpretation_changed'};
    }
  }
  return {};
}

function classify(db, options, rows, previous) {
  if (previous.error) return rows.map(() => ({status: 'conflict'}));
  if (previous.batch) {
    const history = statementBatchRows(db, previous.batch);
    if (history.length !== rows.length || history.some((stored, i) => stored.row_index !== rows[i].rowNumber)) {
      throw bankError('replay_row_mismatch', '批次回执的来源行不完整');
    }
    return history.map(row => row.transaction_id !== null
      ? {status: 'duplicate', transactionId: row.transaction_id}
      : {status: 'suspected', ambiguityId: row.ambiguity_id});
  }

  // 与导入事务相同，只把本批之前已经入库的流水作为候选。每个来源只扫描一次。
  const {references, numberedByReview} = statementReferenceIndex(db, options, rows);
  const amounts = new Map();
  const amountKey = (date, direction, cents) => `${date}|${direction}|${cents}`;
  for (const row of rows) {
    const key = amountKey(row.date, row.direction, row.amountCents);
    if (!amounts.has(key)) {
      amounts.set(key, {rows: 0, firstRow: row.rowNumber, includesUnnumbered: false,
        all: {ids: [], count: 0}, unnumbered: {ids: [], count: 0}});
    }
    const group = amounts.get(key);
    group.rows++;
    if (!row.refId) group.includesUnnumbered = true;
  }
  const transactions = db.prepare(`SELECT id, bank_ref_id, content_fingerprint, txn_date, direction, amount_cents FROM bank_transactions
    WHERE account_set_id=? AND bank_account_id=? AND source_id=? ORDER BY id`);
  for (const stored of transactions.iterate(options.accountSetId, options.bankAccountId, options.sourceId)) {
    rememberReference(references, stored);
    const group = amounts.get(amountKey(stored.txn_date, stored.direction, stored.amount_cents));
    if (!group) continue;
    for (const set of stored.bank_ref_id || numberedByReview.has(stored.id) ? [group.all] : [group.all, group.unnumbered]) {
      set.count++;
      if (set.ids.length < 50) set.ids.push(stored.id);
    }
  }
  return rows.map(row => {
    const prior = references.get(row.refId);
    const group = amounts.get(amountKey(row.date, row.direction, row.amountCents));
    const similar = group.rows > 1 && group.includesUnnumbered ? {similarRowsInFile: group.rows, firstSimilarRow: group.firstRow} : {};
    if (prior) return {...similar, status: !prior.conflict && prior.id && prior.content_fingerprint === row.contentFingerprint ? 'duplicate' : 'conflict', transactionId: prior.id};
    // 原件的摘要可能受 OCR 影响。同额同向同日且一侧无稳定号时只建议核实。
    const matches = row.refId ? group.unnumbered : group.all;
    if (!matches.count) return {...similar, status: 'new'};
    return {...similar, status: 'suspected', candidateCount: matches.count, candidateIds: matches.ids};
  });
}

export function compareStatementRows(db, options, {scope, preview}) {
  if (typeof options.batchId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(options.batchId)) {
    throw bankError('batch_id_invalid', '原件预检和确认需要同一批次号');
  }
  const origin = originOf(options.statement);
  if (scope.registeredSourceId !== options.sourceId || scope.bankAccountId !== options.bankAccountId) {
    throw bankError('bank_statement_source_mismatch', '本次来源及账户必须与已登记的银行账户一致');
  }
  const {identity, registeredAccountNo} = bookIdentity(db, scope);
  const checks = checkStatementOrigin(origin, options.operatorChecks, registeredAccountNo);
  if (Object.keys(checks.operatorChecks).length) origin.operatorChecks = checks.operatorChecks;
  const errors = preview.errors.map(({code, field, rowNumber}) => ({code, field, location: origin.locations[rowNumber - 1] ?? null}));
  if (preview.ok && (origin.locations.length !== preview.rows.length ||
      preview.rows.some((row, index) => row.rowNumber !== index + 1))) {
    throw bankError('bank_statement_location_invalid', '来源行与流水笔数不一致');
  }
  const mappingFingerprint = auditResultDigest(['bank-statement/1', origin.format, origin.locations.map(rowKey), preview.mappingFingerprint,
    preview.rows.map(row => [row.rowNumber, row.contentFingerprint])]);
  const inputDigest = auditResultDigest([identity, options.batchId, options.period, origin, mappingFingerprint]);
  errors.push(...checks.errors);
  // 补核前只展示原件行，避免把目标库的候选流水暴露给归属、单位尚待核实的原件。
  const missing = checks.requiredChecks.length > 0;
  const previous = checks.errors.length ? {error: checks.errors[0].code} :
    preview.ok && !missing ? findPrevious(db, options, origin, mappingFingerprint) : {};
  if (previous.error && !checks.errors.length) errors.push({code: previous.error});
  const decisions = missing && !previous.error ? preview.rows.map(() => ({status: 'unverified'})) : classify(db, options, preview.rows, previous);
  const counts = {new: 0, duplicate: 0, suspected: 0, conflict: 0, repeatedWithinFile: 0};
  if (missing && !previous.error) counts.unverified = 0;
  const rows = preview.rows.map((row, i) => {
    const {rowNumber, date, direction, amountCents, currency, refId, summary, balanceCents} = row;
    const location = origin.locations[rowNumber - 1];
    const decision = decisions[i];
    counts[decision.status]++;
    if (decision.similarRowsInFile) counts.repeatedWithinFile++;
    if (decision.status === 'conflict' && !previous.error) errors.push({code: 'source_transaction_content_changed', rowNumber, location});
    return {rowNumber, location, date, direction, amountCents, currency, refId, summary, balanceCents, ...decision};
  });
  const ok = preview.ok && !errors.length && !missing;
  let confirmDigest = null;
  if (ok) {
    const saved = previous.sameBatch && completedBatchSource(previous.batch);
    // 已提交的同批可凭原确认复查回执。复制或恢复到另一实例后必须重新核实目标。
    confirmDigest = saved?.inputDigest === inputDigest ? saved.confirmDigest : auditResultDigest([inputDigest, decisions]);
  }
  const pendingRows = Object.fromEntries(rows.filter(row => row.status === 'suspected').map(row =>
    [row.rowNumber, {refId: row.refId, balanceCents: row.balanceCents}]));
  return {
    view: redactStatementDisplay({ok, scope, batchId: options.batchId, period: options.period, sourceId: options.sourceId,
      sha256: origin.sha256, format: origin.format, rows, counts, errors, confirmDigest,
      ...(missing && preview.ok && !errors.length && {requiredChecks: checks.requiredChecks})}, registeredAccountNo),
    mappingFingerprint,
    statement: {...origin, inputDigest, confirmDigest, ...(Object.keys(pendingRows).length && {pendingRows})},
  };
}

export function requireStatementConfirmation(view, digest) {
  if (typeof digest !== 'string' || !digestPattern.test(digest)) {
    throw bankError('bank_statement_confirmation_required', '请先检查逐行预览并在本机确认');
  }
  if (!view.ok || view.confirmDigest !== digest) {
    throw bankError('bank_statement_confirmation_changed', '原件、目标或与账库的比对结果已有变化，请重新预览并确认');
  }
}
