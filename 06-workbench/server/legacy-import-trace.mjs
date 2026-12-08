// 旧账 CSV 的定位随本机导入使用的同一份字节快照传递，不接受调用者填好的字段映射。
import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, isAbsolute } from 'node:path';
import { parseImportAmount } from './import-amount.mjs';
import { decodeLegacyImportCsv } from './legacy-import-csv.mjs';
import { loadPinnedOriginal, traceSource } from './report-trace-basis.mjs';

const pathSources = new AsyncLocalStorage();
const recordBasis = new WeakMap();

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

export function importCsvField(file, cells, row, index, inputPointer) {
  if (!file || !Number.isSafeInteger(index) || !cells[index]?.trim()) return null;
  const column = index + 1;
  const leaf = inputPointer.split('/').at(-1), monetary = leaf === 'debit' || leaf === 'credit';
  const input = cells[index].trim();
  const label = { debit: '借方金额', credit: '贷方金额', code: '科目编码', voucher_date: '凭证日期',
    summary: '摘要', word: '凭证字', number: '凭证号', period: '会计期间' }[leaf];
  return { inputPointer, transform: monetary ? 'import-amount' : 'identity',
    actualValue: monetary ? parseImportAmount(input).value : leaf === 'number' ? Number(input) : input,
    parameterLabel: label, target: { label, origin: 'legacy_csv' },
    sources: [{ ...file, row, column, location: `第${row}行，第${column}列`, selectedValue: cells[index] }],
    valueMatched: true };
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
  const mappings = tracked.filter(mapping => mapping.sources.every(source => traceSource(source, root).originalId));
  return legacyCsvCapture(mappings);
}

export function legacyCsvCapture(mappings) {
  if (!mappings.length) return null;
  return { origin: 'legacy_csv', businessLabel: '旧账导入', method: '按旧账 CSV 的实际字段导入',
    rules: [], cashFlowAllocations: [], valueMismatches: 0,
    mappings: mappings.map(mapping => ({ ...mapping, sources: mapping.sources.map(source => ({
      ...source, headers: [[`CSV 第${source.column}列`]],
      rows: [{ rowLabel: `第${source.row}行`, values: [source.selectedValue] }],
    })) })) };
}