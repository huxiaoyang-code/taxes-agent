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

function nonMoneyFormat(format) {
  if (typeof format === 'number') return [9, 10, 18, 19, 20, 21, 32, 33, 45, 46, 47].includes(format);
  const displayed = String(format ?? '');
  if (/[%‰]|万元|千元|亿元|USD|EUR|HKD|JPY|GBP|美元|欧元|港币|港元|日元|英镑|[€£]/i.test(displayed)) return true;
  const formatBody = displayed.replace(/"[^"]*"|\\.|_./g, '').toLowerCase();
  // 占位符末尾的逗号按千缩放，内部逗号只分组。带时间的日历值早已转成日期文本。
  return /[0#?],+(?=[;\s]|$)/.test(formatBody) || /\[[hms]+\]|[hm]+:[ms]+/.test(formatBody);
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

function tableFor(sheet, issues) {
  const rows = [];
  for (const row of sheet.rows) {
    const location = { sheet: sheet.name, row: row.number };
    const cells = row.cells.map(value => value ?? '');
    const nonMoneyColumns = [];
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
      } else if (nonMoneyFormat(format)) nonMoneyColumns.push(column);
    }
    if (cells.some(value => value !== '') || row.invalidCells.length) {
      rows.push({ cells, numericColumns: row.numericColumns, ...(nonMoneyColumns.length ? { nonMoneyColumns } : {}), location });
    }
  }
  return { sheet: sheet.name, rows };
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
