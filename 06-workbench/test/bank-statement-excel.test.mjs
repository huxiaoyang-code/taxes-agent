import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { readBankExcelTables } from '../server/bank-statement-excel.mjs';
import { extractBankStatement } from '../server/bank-statement-source.mjs';

// 两个银行工作簿均为合成资料，含同一对收付款、一张无关表、一张公式表和一张隐藏表。
const sheet = '银行流水';
const longReference = '00000000000000000042';
const xls = readFileSync(new URL('./helpers/bank-statement-excel-1904.xls', import.meta.url));

async function makeXlsx(date1904, withInvalidDate = false) {
  const workbook = new ExcelJS.Workbook();
  workbook.properties.date1904 = date1904;
  workbook.addWorksheet('说明').getCell('A1').value = '合成验收资料';
  const rows = workbook.addWorksheet(sheet);
  rows.mergeCells('A1:D1');
  rows.getCell('A1').value = '合成银行流水';
  rows.getRow(3).values = ['交易日期', '收入', '支出', '流水号'];
  rows.getRow(6).values = [new Date('2026-01-09T21:30:00Z'), 93.27, null, longReference];
  rows.getCell('A6').numFmt = 'yyyy"年"mm"月"dd"日" hh:mm';
  rows.getCell('B6').numFmt = '#,##0.00';
  rows.getRow(9).values = ['2026-01-10', null, 57.31, 1234567890123456];
  if (withInvalidDate) {
    rows.getCell('A10').value = 60;
    rows.getCell('A10').numFmt = 'mm-dd-yy';
  }
  workbook.addWorksheet('公式').getCell('A3').value = { formula: '1+2', result: 3 };
  workbook.addWorksheet('隐藏', { state: 'hidden' }).getCell('A1').value = '合成隐藏数据';
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

function verifyStatement(data) {
  assert.deepEqual(data.issues, []);
  assert.equal(data.tables.length, 1);
  const [table] = data.tables;
  assert.equal(table.sheet, sheet);
  assert.deepEqual(table.rows.map(r => r.location.row), [1, 3, 6, 9]);
  assert.deepEqual(table.rows[2], {
    cells: ['2026-01-09', '93.27', '', longReference],
    numericColumns: [0, 1], location: { sheet, row: 6 },
  });
  assert.deepEqual(table.rows[3].cells, ['2026-01-10', '', '57.31', '1234567890123456']);
  assert.deepEqual(table.rows[3].numericColumns, [2, 3]);
}

test('XLSX 两套日期系统保留原表行、金额和文本流水号', async () => {
  for (const date1904 of [true, false]) {
    verifyStatement(await readBankExcelTables(await makeXlsx(date1904), '.xlsx', { sheet }));
  }
});

test('XLSX 排除隐藏表，标出公式、Excel 虚构闰日的位置', async () => {
  const workbook = await makeXlsx(false, true);
  const read = await readBankExcelTables(workbook, '.xlsx');
  assert.deepEqual(read.tables.map(t => t.sheet), ['说明', sheet, '公式']);
  assert.deepEqual(read.issues, [
    { code: 'statement_excel_date_invalid', location: { sheet, row: 10, column: 1 } },
    { code: 'statement_excel_formula', location: { sheet: '公式', row: 3, column: 1 } },
  ]);
  assert.equal(read.tables[2].rows[0].cells[0], '');
  await assert.rejects(readBankExcelTables(workbook, '.xlsx', { sheet: '隐藏' }), { code: 'statement_sheet_missing' });
});

test('XLS 真实 BIFF8 原件保留两笔明细，并能识别缓存值为空的公式', async t => {
  let statement;
  try {
    statement = await readBankExcelTables(xls, '.xls', { sheet });
  } catch (error) {
    if (error.code !== 'statement_xls_reader_unavailable') throw error;
    return t.skip('本机没有安装 .xls 可选依赖 xlrd');
  }
  verifyStatement(statement);
  const all = await readBankExcelTables(xls, '.xls');
  assert.deepEqual(all.tables.map(t => t.sheet), ['说明', sheet, '公式']);
  assert.deepEqual(all.issues, [{ code: 'statement_excel_formula', location: { sheet: '公式', row: 3, column: 1 } }]);
  await assert.rejects(readBankExcelTables(xls, '.xls', { sheet: '其他' }), { code: 'statement_sheet_missing' });
});

test('旧格式读取器缺失时给出明确失败，超量和错扩展名不进入解析', async () => {
  const previous = process.env.FINANCE_PYTHON_PATH;
  try {
    process.env.FINANCE_PYTHON_PATH = 'nonexistent-bank-statement-test-python';
    await assert.rejects(readBankExcelTables(xls, '.xls'), { code: 'statement_xls_reader_unavailable' });
    await assert.rejects(readBankExcelTables(Buffer.alloc(5 * 1024 * 1024 + 1), '.xls'), { code: 'statement_excel_size_invalid' });
    await assert.rejects(readBankExcelTables(xls, '.zip'), { code: 'statement_excel_format' });
  } finally {
    if (previous === undefined) delete process.env.FINANCE_PYTHON_PATH;
    else process.env.FINANCE_PYTHON_PATH = previous;
  }
});

test('兼容 openpyxl 的合并标题与 ISO 日期，百分比和缩放单元格标出原列', async () => {
  const original = readFileSync(new URL('./helpers/bank-statement-excel-openpyxl.xlsx', import.meta.url));
  const { tables, issues } = await readBankExcelTables(original, '.xlsx');
  assert.deepEqual(issues, []);
  assert.deepEqual(tables.map(table => table.sheet), ['流水', '单元格格式']);
  assert.deepEqual(tables[0].rows[2], {
    cells: ['2026-01-09', '93.27', '', longReference], numericColumns: [1], location: { sheet: '流水', row: 3 },
  });
  const source = tables[1].rows[1];
  assert.deepEqual(source.numericColumns, [0, 1, 3]);
  assert.deepEqual(source.nonMoneyColumns, [1, 3]);
  assert.equal(source.cells[0], '20260109');

  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('流水').addRow(['账单']);
  workbook.addWorksheet('附表', { state: 'hidden' }).getCell('A1').value = { formula: 'IF(1,"A","B")', result: 'A' };
  const selected = await readBankExcelTables(Buffer.from(await workbook.xlsx.writeBuffer()), '.xlsx', { sheet: '流水' });
  assert.deepEqual(selected.issues, []);
  assert.equal(selected.tables[0].rows[0].cells[0], '账单');
});

test('同一笔 93.27 元的原件预检区分人民币、地区排版、外币和缩放单位', async () => {
  const review = [
    '"$"#,##0.00', '\\$#,##0.00', '$#,##0.00', '[$$-409]#,##0.00', '[$CAD-en-CA]0.00', '0.00"CHF"',
    '0.00"₩"', '0.00"¢"', '0.00"元/股"', '0.00"万元"', '0.00"角"', '0.00"分"', '0.00"million"',
    '0.00‰', '0,.00', '#,##0.00,;(#,##0.00,)', '[$¥-411]0.00', '[$-ja-JP]"¥"0.00',
    5, 6, 7, 8, 42, 44, 63, 65,
  ];
  const accept = [
    'General', '#,##0.00;[Red](#,##0.00);"-";@', '[$-zh-CN]#,##0.00', '[$-0804]0.00',
    '[$¥-804]#,##0.00', '[$￥-zh-CN]#,##0.00', '"人民币"#,##0.00', '0.00"人民币元"', '[$CNY-en-US]0.00',
    '[$-ja-JP]#,##0.00', '0.00_);[红色](0.00)', '0.00;(0.00);"-";"USD "@',
    0, 1, 2, 3, 4, 37, 38, 39, 40, 41, 43, 49,
  ];
  const formats = [...review, ...accept];
  const workbook = new ExcelJS.Workbook();
  const tab = workbook.addWorksheet(sheet);
  tab.addRow(['日期', '收入', '支出', '流水号']);
  for (const [index, format] of formats.entries()) {
    const row = tab.addRow(['2026-01-09', 93.27, null, 'SYN-' + index]);
    row.getCell(2).numFmt = typeof format === 'number' ? '0.00"SYNBUILTIN' + format + '"' : format;
  }
  // ExcelJS 以字符串写样式。回填真实内置 numFmtId，确保测试读取的是文件内的编号。
  const parts = unzipSync(await workbook.xlsx.writeBuffer());
  const styles = strFromU8(parts['xl/styles.xml']);
  const ids = new Map([...styles.matchAll(/<numFmt numFmtId="(\d+)" formatCode="[^"]*SYNBUILTIN(\d+)[^"]*"/g)].map(m => [m[1], m[2]]));
  assert.equal(ids.size, formats.filter(f => typeof f === 'number').length);
  parts['xl/styles.xml'] = strToU8(styles.replace(/(<xf\b[^>]*?\bnumFmtId=")(\d+)(")/g,
    (_, start, id, end) => start + (ids.get(id) ?? id) + end));

  const result = await extractBankStatement({ bytes: Buffer.from(zipSync(parts)), extension: '.xlsx' }, { period: '2026-01' });
  assert.deepEqual(result.errors, review.map((_, i) => ({
    code: 'statement_excel_amount_format', field: 'debit', location: { sheet, row: i + 2 },
  })));
  assert.deepEqual(result.statement.locations.map(item => item.row), accept.map((_, i) => review.length + i + 2));
  assert.equal(result.csvText.split('"93.27"').length - 1, accept.length);
});
