// 旧账文件的定位随本机导入使用的同一份字节快照传递。
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { basename, isAbsolute, join } from 'node:path';
import { parseImportAmount } from './import-amount.mjs';
import { decodeLegacyImportBytes, decodeLegacyImportCsv, LegacyImportInputError } from './legacy-import-csv.mjs';
import { loadPinnedOriginal, traceSource } from './report-trace-basis.mjs';

const pathSources = new AsyncLocalStorage();
const recordBasis = new WeakMap();
const scopedFiles = new WeakMap();

export function withLegacyImportPathSources(sources, run) {
  return pathSources.run(sources, run);
}

export function readLegacyImportTraceFiles(texts, encoding) {
  const input = pathSources.getStore(), root = process.env.FINANCE_SOURCE_ROOT;
  const files = {};
  for (const slot of ['openings', 'vouchers']) {
    const ref = input?.[slot];
    if (typeof ref?.path !== 'string' || !isAbsolute(ref.path) || !/\.csv$/i.test(ref.path)
        || !Number.isSafeInteger(ref.bytes) || !/^[a-f0-9]{64}$/.test(ref.sha256 ?? '')
        || typeof texts[slot] !== 'string') continue;
    const file = traceSource({
      path: ref.path, fileName: basename(ref.path), bytes: ref.bytes, sha256: ref.sha256, format: 'csv',
    }, root);
    const bytes = loadPinnedOriginal(file);
    if (bytes && decodeLegacyImportCsv(bytes, encoding, slot) === texts[slot]) files[slot] = file;
  }
  return files;
}

const csvSlots = Object.freeze({ openings: '期初余额.csv', vouchers: '凭证.csv' });
export function receivedImportCsv(slot, bytes, name) {
  if (!Object.hasOwn(csvSlots, slot)) return null;
  const originalName = typeof name === 'string' && /^[^/\\:\u0000-\u001f]{1,255}\.(csv|txt)$/iu.test(name) ? name : null;
  return { fileName: originalName ?? csvSlots[slot], namedOriginal: Boolean(originalName), csvSlot: slot, format: 'csv',
    bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

function importFileForScope(file, root, preferredRoot) {
  if (!scopedFiles.has(file)) scopedFiles.set(file, new Map());
  const cache = scopedFiles.get(file), scope = JSON.stringify([root, preferredRoot]);
  if (!cache.has(scope)) {
    // 浏览器只提供文件名。先核对明确的企业子目录，再核对获准的本账套目录。
    const candidates = file.namedOriginal ? [...new Set([preferredRoot, root])].filter(Boolean)
      .map(directory => ({ ...file, path: join(directory, file.fileName) })) : [];
    const verified = candidates.find(candidate => loadPinnedOriginal(candidate));
    const reference = traceSource(verified ?? file, root);
    cache.set(scope, reference.originalId ? reference : null);
  }
  return cache.get(scope);
}

export function importCsvField(file, cells, row, index, inputPointer) {
  if (!file || !Number.isSafeInteger(index)) return null;
  const column = index + 1;
  return importField(file, cells[index], inputPointer, { row, column, location: `第${row}行，第${column}列` });
}

function importField(file, selectedValue, inputPointer, position) {
  if (!['number','string'].includes(typeof selectedValue) || !String(selectedValue).trim()) return null;
  const leaf = inputPointer.split('/').at(-1), monetary = leaf === 'debit' || leaf === 'credit';
  const input = String(selectedValue).trim();
  const label = { debit: '借方金额', credit: '贷方金额', code: '科目编码', voucher_date: '凭证日期',
    summary: '摘要', word: '凭证字', number: '凭证号', period: '会计期间' }[leaf];
  return { inputPointer, transform: monetary ? 'import-amount' : 'identity',
    actualValue: monetary ? parseImportAmount(input).value : leaf === 'number' ? Number(input) : input,
    parameterLabel: label, target: { label, origin: 'legacy_file' },
    sources: [{ file, ...position, selectedValue }],
    valueMatched: true };
}

export function readLegacyImportJson(input) {
  const errorCode = 'legacy_import_json_invalid';
  const bytes = decodeLegacyImportBytes(input?.base64, errorCode);
  let payload;
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new LegacyImportInputError(errorCode); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new LegacyImportInputError(errorCode);
  const safeName = typeof input.name === 'string' && /^[^/\\:\u0000-\u001f]{1,255}\.json$/iu.test(input.name) ? input.name : null;
  const file = { fileName: safeName ?? '旧账.json', namedOriginal: Boolean(safeName), jsonUpload: true, format: 'json',
    bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const values = (row, prefix, fields, targetPrefix = '') => fields.map(field =>
    importField(file, row[field], targetPrefix + '/' + field, { location: prefix + '/' + field }));
  const records = (rows, visit) => {
    if (Array.isArray(rows)) rows.forEach((row, i) => { if (row && typeof row === 'object' && !Array.isArray(row)) visit(row, i); });
  };
  records(payload.opening_balances, (row, i) => setImportTrace(row, values(row, '/opening_balances/' + i, ['code','debit','credit'])));
  records(payload.vouchers, (voucher, i) => {
    const prefix = '/vouchers/' + i, mappings = values(voucher, prefix, ['period','word','summary']);
    const numberKey = voucher.numberRaw == null ? 'number' : 'numberRaw';
    mappings.push(importField(file, voucher[numberKey], '/number', { location: prefix + '/' + numberKey }));
    let date = importField(file, voucher.date, '/voucher_date', { location: prefix + '/date' });
    if (!date && Array.isArray(voucher.dates)) date = voucher.dates.map((value, index) =>
      importField(file, value, '/voucher_date', { location: prefix + '/dates/' + index })).find(Boolean);
    mappings.push(date);
    records(voucher.entries, (entry, j) => {
      const location = '/entries/' + j;
      mappings.push(...values(entry, prefix + location, ['code','summary','debit','credit'], location));
    });
    setImportTrace(voucher, mappings);
  });
  return payload;
}

export function setImportTrace(record, mappings) {
  const present = mappings?.filter(Boolean);
  if (present?.length) recordBasis.set(record, present);
  return record;
}

export function copyImportTrace(from, to) {
  return setImportTrace(to, recordBasis.get(from));
}

export function getImportTrace(record, resolveRoot) {
  const tracked = recordBasis.get(record);
  if (!tracked) return null;
  const root = resolveRoot();
  const { format, namedOriginal } = tracked[0].sources[0].file;
  const preferredRoot = namedOriginal ? resolveRoot(true) : root;
  const mappings = tracked.flatMap(mapping => {
    if (format === 'json') {
      const path = mapping.inputPointer.split('/').slice(1);
      let value = path.reduce((object, key) => object?.[key], record);
      if (path.length > 1 && path.at(-1) === 'summary') value ||= record.summary || '';
      if (value !== mapping.actualValue) return [];
    }
    const sources = mapping.sources.map(({ file, ...field }) => {
      const original = importFileForScope(file, root, preferredRoot);
      return original && { ...original, ...field };
    });
    return sources.every(Boolean) ? [{ ...mapping, sources }] : [];
  });
  return legacyFileCapture(mappings, format);
}

export function legacyFileCapture(mappings, format = 'csv') {
  if (!mappings.length) return null;
  const type = format === 'json' ? 'JSON' : 'CSV';
  return { origin: 'legacy_' + format, businessLabel: '旧账导入', method: '按旧账 ' + type + ' 的实际字段导入',
    rules: [], cashFlowAllocations: [], valueMismatches: 0,
    mappings: mappings.map(mapping => ({ ...mapping, sources: mapping.sources.map(source => ({
      ...source, headers: [[type === 'JSON' ? 'JSON 字段' : `CSV 第${source.column}列`]],
      rows: [{ rowLabel: source.location, values: [source.selectedValue] }],
    })) })) };
}