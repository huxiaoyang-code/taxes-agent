import { parseBankCsvRecords, readCsvRecords } from './bank-import.mjs';
import { readDeliveryWorkbook } from './delivery-workbook.mjs';
import { readInvoiceXlsxTables } from './offline-invoice-xlsx.mjs';
import { readPlanError, readPlanRow, sourceReadDigest, validateReadPlan } from './source-read-plan.mjs';

// 读取本机原件的实际表序、行、列和源摘要。布局中的原值只供本机字段核验及脱敏投影。
export function readSourceTableLayout(source, {kind, readPlan, delivery = false}) {
  if (!Buffer.isBuffer(source?.bytes) || source.bytes.length === 0 || source.bytes.length > 5 * 1024 * 1024)
    throw readPlanError('source_digest_invalid');
  const sha256 = sourceReadDigest(source.bytes);
  if (source.sha256 !== undefined && source.sha256 !== sha256) throw readPlanError('source_read_plan_source_changed');
  if (readPlan !== undefined) validateReadPlan(readPlan, {kind, sha256});
  if (source.extension === '.xlsx' && delivery) {
    const tables = readDeliveryWorkbook(source.bytes).map(sheet => ({sheet: sheet.name, date1904: sheet.date1904, metadata: sheet.metadata,
      mergedRanges: sheet.mergedRanges, hidden: sheet.hidden,
      rows: sheet.rows.map(row => ({...row, location: {row: row.number}}))}));
    return {sha256, tables};
  }
  if (source.extension === '.xlsx') return {sha256, tables: readInvoiceXlsxTables(source.bytes,
    kind === 'invoice' || kind === 'bank-material' ? {typed: true, evidence: true} : {})};
  if (source.extension !== '.csv') throw readPlanError('material_kind_unsupported');
  let text;
  try { text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(source.bytes); }
  catch { throw readPlanError('csv_invalid_or_empty'); }
  const csvRecords = readCsvRecords(text);
  const {records, errors} = csvRecords;
  if (errors.length) throw readPlanError('csv_invalid_or_empty');
  const rows = records.map(({cells, line, offset}) => ({cells, location: {row: line}, offset}));
  return {sha256, tables: [{rows}], csvRecords, text: text.replace(/^\uFEFF/u, '')};
}

// 调用方已经按业务语义核实 columns。XLSX 原值仍交给该业务的原读取器核对单元格类型。
export function readMappedSourceRows(source, layout, readPlan, columns, readXlsx) {
  const table = layout.tables[readPlan.table - 1];
  if (table?.issue) throw readPlanError(table.issue);
  const header = readPlanRow(layout.tables, readPlan);
  if (source.extension === '.xlsx') {
    if (typeof table.sheet !== 'string' || !table.sheet.length || table.sheet.length > 31 || readPlan.headerRow >= 10000)
      throw readPlanError('mapping_invalid');
    return readXlsx(source.bytes, {sheet: table.sheet, headerRow: readPlan.headerRow, columns});
  }
  // 业务序号从表头后的第一笔起算，物理行号来自原件第一次解析的记录。
  const position = table.rows.indexOf(header);
  const parsed = parseBankCsvRecords({...layout.csvRecords, records: layout.csvRecords.records.slice(position)}, {ignoreBlankRows: false});
  if (!parsed.ok || !parsed.rows.length) throw readPlanError('csv_invalid_or_empty');
  const index = new Map(Object.keys(columns).map(field => [field, readPlan.columns[field] - 1]));
  return {...parsed, index};
}
