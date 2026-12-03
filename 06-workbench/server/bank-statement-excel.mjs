import { spawnSync } from 'node:child_process';
import { readDeliveryWorkbook } from './offline-invoice-xlsx.mjs';
import { readBankSpreadsheetParts } from './bank-statement-excel-ooxml.mjs';
import { xlsReaderSource } from './bank-statement-excel-runtime.mjs';

const MAX_BYTES = 5 * 1024 * 1024;

function reject(code, message) {
  throw Object.assign(new Error(message), { code });
}

// 只在格式能确定日历日期时解释序号。按原工作簿的日期系统处理，避开 Excel 的虚构闰日。
function calendarFormat(format) {
  if (typeof format === 'number') return [14, 15, 22, 30, 31].includes(format);
  const pattern = String(format ?? '').split(';')[0].replace(/"[^"]*"|\\.|\[[^\]]*\]/g, '').toLowerCase();
  return /y/.test(pattern) && /m/.test(pattern) && /d/.test(pattern);
}

// 41、43 是不带币种的会计排版。5–8、42、44 等跟随 Excel 地区显示币种，不能据此确认人民币。
const unitlessBuiltinFormats = new Set([0, 1, 2, 3, 4, 11, 12, 13, 37, 38, 39, 40, 41, 43, 48, 49, 59, 60, 61, 62, 69, 70]);
const formatControls = /^(?:black|blue|cyan|green|magenta|red|white|yellow|color\s*[1-9]\d?|[黑蓝藍青绿綠紫红紅白黄黃]色?|颜(?:色)?\s*\d+|顏色\s*\d+|(?:dbnum|natnum)\d+|(?:<=|>=|<>|<|>|=)[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/iu;
const yuanSymbol = /^(?:(?:CNY|RMB|CN)\s*¥|CNY|RMB|人民币(?:元|圆)?|人民幣(?:元|圓)?|[元圆圓¥])$/iu;

function moneyFormatUnit(format) {
  if (typeof format === 'number') return unitlessBuiltinFormats.has(format) ? undefined : 'unsupported';
  const parts = [''];
  const labels = [''];
  const mainlandYuanLocale = new Set();
  let japaneseLocale = false;
  // 引号和反斜杠显示原文；下划线只留字宽；星号重复下一字符。第 4 段仅用于文本。
  const tokens = String(format ?? '').normalize('NFKC').match(/"[^"]*"|\\.|_.|\*.|\[[^\]]*\]|;|[^"\\_*[\];]+|./gsu) ?? [];
  for (const token of tokens) {
    if (token === ';') {
      if (parts.length === 3) break;
      parts.push('');
      labels.push('');
      continue;
    }
    const section = parts.length - 1;
    if (token.startsWith('_')) continue;
    if (token.startsWith('[')) {
      const control = token.slice(1, -1);
      if (formatControls.test(control)) continue;
      const currency = /^\$([^-]*)(?:-([a-z\d]+(?:-[a-z\d]+)*))?$/iu.exec(control);
      if (!currency || (!currency[1] && !currency[2])) return 'unsupported';
      if (currency[1] && !yuanSymbol.test(currency[1].trim())) return 'unsupported';
      japaneseLocale ||= /^(?:0*411|ja(?:-|$))/iu.test(currency[2] ?? '');
      if (/^(?:0*804|zh-(?:Hans-)?CN)$/iu.test(currency[2] ?? '')) mainlandYuanLocale.add(section);
      labels[section] += currency[1];
    } else if (token.startsWith('"') || token.startsWith('\\') || token.startsWith('*')) {
      labels[section] += token.startsWith('"') ? token.slice(1, -1) : token.slice(1);
    } else {
      const pattern = token.replace(/General|G\/通用格式|常[规規]/giu, '0');
      parts[section] += pattern;
      labels[section] += pattern.replace(/[Ee](?=[+-][0#?])|[0#?@.,/()+\s-]+/gu, ' ');
      continue;
    }
    parts[section] += ' ';
  }
  const literals = labels.join(' ');
  if (japaneseLocale && literals.includes('¥') && !/CNY|RMB|人民币|人民幣|CN¥/iu.test(literals)) return 'unsupported';
  const otherUnits = literals.replace(/CNY|RMB|CN¥|人民币|人民幣|[元圆圓]整?|[¥零]/giu, '');
  if (!/^[\s().,+/:\-−—–]*$/u.test(otherUnits)) return 'unsupported';
  // 只有整数部分、夹在数字占位符之间的逗号用于分组。其余逗号可将金额缩放千倍。
  if (!parts.some(part => /[0#?@]/u.test(part)) ||
      parts.some(part => /(?<![0#?]),|,(?![0#?])|\.[^;]*,/u.test(part))) return 'unsupported';
  // 仅以不含歧义的显示文字认定单位。空白地区格式或单个 ¥ 仍需核实。
  const numericSections = parts.flatMap((part, i) => /[0#?]/u.test(part) ? [i] : []);
  if (numericSections.length && numericSections.every(i => /CNY|RMB|人民币|人民幣|CN¥|[元圆圓]/iu.test(labels[i])
      || mainlandYuanLocale.has(i) && labels[i].includes('¥'))) return 'CNY';
}

function excelDate(raw, date1904) {
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return null;
  const day = Number(raw.split('.')[0]);
  if (day > 2958465 || (!date1904 && (day === 0 || day === 60))) return null;
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31);
  const offset = !date1904 && day > 60 ? day - 1 : day;
  const iso = new Date(epoch + offset * 86400000).toISOString();
  return iso[0] === '+' ? null : iso.slice(0, 10);
}

// Excel 将同一对齐区域的片段按出现顺序拼接。字体、字号、颜色只影响字形；
// 不能拿运行时的页码、文件名或图片猜账单单位和账号。
function printCells(value, sheet) {
  const zones = { L: '', C: '', R: '' };
  let zone = 'C';
  const tokens = value.match(/&&|&"[^"]*"|&K(?:\d{2}\.?[+-]\d{3}|[\da-f]{6})|&\d+|&[PN][+-]\d+|&\[[^\]]+\]|&.|[^&]+|&/gisu) ?? [];
  for (const token of tokens) {
    const code = token.toUpperCase();
    if (['&L', '&C', '&R'].includes(code)) zone = code[1];
    else if (token === '&&') zones[zone] += '&';
    else if (!token.startsWith('&')) zones[zone] += token;
    else if (/^&(?:[BIUESXYOH]$|"[^"]*"$|K(?:\d{2}\.?[+-]\d{3}|[\da-f]{6})$|\d{1,3}$)/iu.test(token)) continue;
    else if (code === '&A' || code === '&[TAB]') zones[zone] += sheet;
    else if (/^&(?:P(?:[+-]\d+)?|\[PAGE\])$/iu.test(token)) zones[zone] += '〔页码〕';
    else if (/^&(?:N(?:[+-]\d+)?|\[PAGES\])$/iu.test(token)) zones[zone] += '〔总页数〕';
    else zones[zone] += '〔未取得的打印字段〕';
  }
  return Object.values(zones).flatMap(text => text
    .replace(/(?:\bpage\s*〔页码〕(?:\s*(?:of|\/)\s*〔总页数〕)?|(?:第\s*)?〔页码〕\s*页(?:\s*[/，,]?\s*(?:共\s*)?〔总页数〕\s*页)?)/giu, '\n')
    .split(/[\r\n]+/u).map(cell => cell.trim())
    .filter(cell => cell && !/^(?:〔页码〕|〔总页数〕)(?:\s*\/\s*〔总页数〕)?$/u.test(cell)));
}

// 两种 Excel 读取器使用同一真实矩形边界。只标注主格，不展开空行，也不复制账号、币种或金额。
function mergedBoundaries(ranges) {
  const byRow = new Map(), occupiedUntil = new Uint32Array(256);
  for (const [top,bottom,left,right] of ranges.sort((a,b) => a[0] - b[0])) {
    if (top > 10000 || left >= occupiedUntil.length) continue;
    if (top < 1 || top > bottom || left < 0 || left > right) reject('statement_excel_unreadable','工作表合并范围无效。');
    for (let col = left; col <= right && col < occupiedUntil.length; col++) {
      if (occupiedUntil[col] >= top) reject('statement_excel_unreadable','工作表合并范围重叠。');
      occupiedUntil[col] = bottom;
    }
    const bounds = byRow.get(top) ?? {};
    if (right > left) (bounds.mergedColumnEnds ??= {})[left] = right;
    if (bottom > top) (bounds.mergedRowEnds ??= {})[left] = bottom;
    byRow.set(top,bounds);
  }
  return byRow;
}

function tableFor(sheet, issues) {
  const rows = [];
  const boundaries = mergedBoundaries(sheet.mergedRanges);
  for (const row of sheet.rows) {
    const location = { sheet: sheet.name, row: row.number };
    const cells = row.cells.map(value => value ?? '');
    const nonMoneyColumns = [], yuanColumns = [];
    for (const [column, code] of row.invalidCells) {
      cells[column] = '';
      issues.push({ code, location: { ...location, column: column + 1 } });
    }
    for (const column of row.numericColumns) {
      const format = row.formats[column];
      if (calendarFormat(format)) {
        const date = excelDate(cells[column], sheet.date1904);
        if (!date) issues.push({ code: 'statement_excel_date_invalid', location: { ...location, column: column + 1 } });
        cells[column] = date ?? '';
      } else {
        const unit = moneyFormatUnit(format);
        if (unit === 'unsupported') nonMoneyColumns.push(column);
        if (unit === 'CNY') yuanColumns.push(column);
      }
    }
    if (cells.some(value => value !== '') || row.invalidCells.length) {
      rows.push({ cells, numericColumns: row.numericColumns, ...boundaries.get(row.number),
        ...(row.blankColumns?.length && {blankColumns:row.blankColumns}),
        ...(nonMoneyColumns.length ? { nonMoneyColumns } : {}),
        ...(yuanColumns.length ? {yuanColumns} : {}), location });
      boundaries.delete(row.number);
    }
  }
  const metadata = [];
  for (const { section, variant, text } of sheet.printFields ?? []) {
    const cells = printCells(text, sheet.name);
    if (cells.length) metadata.push({ cells, location: { sheet: sheet.name, section, variant } });
  }
  // 空值栏的主格可能独占一行。只保留它的原始边界供字段配对，不把空行送进交易解析。
  const emptyMergedRows = Array.from(boundaries, ([row,bounds]) => ({cells:[],location:{sheet:sheet.name,row},...bounds}));
  return {sheet:sheet.name, rows, metadata, ...(emptyMergedRows.length && {emptyMergedRows})};
}

function readXlsx(bytes, selectedSheet) {
  // 复用工作台对 ZIP 中央目录、实际解压量、外部关系及 XML 的校验。
  try {
    readDeliveryWorkbook(bytes);
  } catch (error) {
    // 这些错误发生在 ZIP 完整解压及限额校验之后，例如 openpyxl 的工作簿保护元素、
    // 标准 ISO 日期单元格、附表中带字符串缓存的公式。只从可见且选定的页读取字面单元格。
    if (!['xlsx_structure_unsupported', 'xlsx_cell_type_unsupported', 'xlsx_string_escape_unsupported'].includes(error.code)) throw error;
  }
  // 银行适配需要原始十进制文本、原类型及单元格格式来区分金额、日期和流水号。
  return readBankSpreadsheetParts(bytes, selectedSheet);
}

function readXls(bytes, selectedSheet) {
  const executable = process.env.FINANCE_PYTHON_PATH || (process.platform === 'win32' ? 'python' : 'python3');
  const header = Buffer.from(JSON.stringify({ sheet: selectedSheet }) + '\n');
  const run = spawnSync(executable, ['-E', '-P', '-c', xlsReaderSource], {
    input: Buffer.concat([header, bytes]), windowsHide: true, timeout: 30000, maxBuffer: MAX_BYTES * 4,
  });
  if (run.error?.code === 'ENOENT' || run.status === 3) {
    reject('statement_xls_reader_unavailable', '读取旧格式 .xls 需要本机 Python 3.11 及以上版本和 xlrd 2.x。');
  }
  if (run.error) reject('statement_xls_reader_failed', '本机 .xls 读取器未能在限额内完成。');
  if (run.status === 4) reject('statement_xls_limit', '工作表超过 .xls 读取限额。');
  if (run.status !== 0) reject('statement_xls_unreadable', '无法读取该 .xls，请使用未加密的 Excel 95–2003 工作簿。');
  return JSON.parse(run.stdout.toString('utf8'));
}

export async function readBankExcelTables(bytes, extension, { sheet } = {}) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_BYTES) {
    reject('statement_excel_size_invalid', 'Excel 银行流水原件须在 5 MiB 以内。');
  }
  if (extension !== '.xlsx' && extension !== '.xls') reject('statement_excel_format', '需要 .xlsx 或 .xls 工作簿。');
  if (sheet !== undefined && (typeof sheet !== 'string' || !sheet || sheet.length > 31)) {
    reject('statement_sheet_missing', '请提供原工作簿中的完整工作表名称。');
  }
  const sheets = extension === '.xlsx' ? readXlsx(bytes, sheet) : readXls(bytes, sheet);
  if (!sheets.length) reject('statement_sheet_missing', '工作簿中找不到所选的可见工作表。');
  const issues = [];
  const tables = sheets.map(item => tableFor(item, issues));
  return { tables, issues };
}
