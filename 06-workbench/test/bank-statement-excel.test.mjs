import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { readBankExcelTables } from '../server/bank-statement-excel.mjs';
import { extractBankStatement } from '../server/bank-statement-source.mjs';
import {statementAccountDigest} from '../server/bank-statement-account.mjs';

async function examineRoles(rows, options = {}) {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('明细').addRows(rows);
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
  return extractBankStatement({bytes,extension:'.xlsx'}, {period:'2026-01', ...options});
}

test('本方、对手和整张结单的单位各有来源，只有真缺项才交给操作者', async () => {
  const account = ['本方账号：009931660287'];
  const counterparty = [['对手方信息'],['户名','合成采购企业'],['币种','人民币元']];
  const detail = [['交易明细'],['日期','收入','支出','流水号','余额'],['2026-01-23','32.16',null,'SCOPE-A','243.80']];
  const missing = await examineRoles([account,...counterparty,...detail]);
  assert.deepEqual(missing.errors, []);
  assert.equal(missing.statement.locations.length, 1);
  assert.equal(missing.statement.unitLocation, undefined);
  const ours = await examineRoles([account,['金额单位：人民币元'],...counterparty.slice(0,2),['币种','美元'],...detail]);
  assert.deepEqual(ours.errors, []);
  assert.deepEqual(ours.statement.unitLocation, {sheet:'明细',row:2});
  const exact = await examineRoles([account,['本方信息',null,'对手方信息'],['币种','人民币','币种','人民币'],
    ['金额单位','人民币元','金额单位','分'],...detail]);
  assert.deepEqual(exact.errors, []);
  assert.deepEqual(exact.statement.unitLocation, {sheet:'明细',row:4});
  const foreign = await examineRoles([['美元活期存款账户对账单'],account,...counterparty,...detail]);
  assert.ok(foreign.errors.some(e => e.code === 'statement_currency_or_unit_unsupported' && e.location.row === 1));
  assert.deepEqual(foreign.statement.locations, []);
  const unclear = await examineRoles([account,['关联方信息'],['币种','人民币元'],...detail]);
  assert.ok(unclear.errors.some(e => e.code === 'statement_currency_or_unit_unsupported'));
  assert.deepEqual(unclear.statement.locations, []);
});

test('交易表只用所属列核对本方币种，原始列号及末笔位置保持一致', async () => {
  const make = (ourCurrency, theirCurrency) => [
    ['本方账号：009931660287'],[null,null,null,null,'本方','对手方'],
    ['日期','收入','支出','流水号','币种','币种'],
    ['2026-01-23','7.26',null,'SCOPE-B',ourCurrency,theirCurrency]
  ];
  const mapping = {columns:{date:'日期',debit:'收入',credit:'支出',refId:'流水号',currency:'币种'},amountMode:'debit_credit',currency:'CNY'};
  for (const options of [{},{mapping}]) {
    const good = await examineRoles(make('人民币元','美元'), options);
    assert.deepEqual(good.errors, []);
    assert.deepEqual(good.statement.unitLocation, {sheet:'明细',row:4});
    assert.equal(good.statement.locations[0].row, 4);
    const bad = await examineRoles(make('美元','人民币元'), options);
    assert.ok(bad.errors.some(e => e.code === 'statement_currency_or_unit_unsupported' && e.location.row === 4));
    assert.deepEqual(bad.statement.locations, []);
  }
});

test('明确的末尾单位约束整表，交易摘要里单独剩下的字样不能签发流水', async () => {
  const rows = [['本方卡号：009931660287'],['日期','收入','支出','流水号','摘要'],['2026-01-23','8.35',null,'SCOPE-C','销售']];
  for (const footer of [[['本表计量单位','人民币元']],[['本表计量单位'],['人民币元']],
    [['本表计量单位','CNY（人民币元）']]]) {
    const result = await examineRoles([...rows,...footer]);
    assert.deepEqual(result.errors, []);
    assert.equal(result.statement.locations.length, 1);
    assert.equal(result.statement.unitLocation.row, 3 + footer.length);
  }
  const minor = await examineRoles([...rows,['本表计量单位'],['分（人民币辅币）']]);
  assert.deepEqual(minor.statement.locations, []);
  assert.ok(minor.errors.some(e => e.code === 'statement_currency_or_unit_unsupported' && e.location.row === 5));
  const orphan = await examineRoles([...rows,[null,null,null,null,'Amounts in yuan.']]);
  assert.ok(orphan.errors.some(e => e.location.row === 4));
  assert.equal(orphan.statement.unitLocation, undefined);
});

test('合并的本方和对手列各自使用印出的终点，对手余额不取代本方余额', async () => {
  const book = new ExcelJS.Workbook(), page = book.addWorksheet('分组流水');
  page.addRows([['本方账号：009931660287'],[null,null,null,null,'本方',null,'对手方'],
    ['日期','收入','支出','流水号','币种','余额','币种','余额'],
    ['2026-01-23','7.26',null,'MERGED','人民币元','92.38','美元','1234.56']]);
  page.mergeCells('E2:F2');
  page.mergeCells('G2:H2');
  const bytes = Buffer.from(await book.xlsx.writeBuffer());
  const parts = await readBankExcelTables(bytes,'.xlsx');
  assert.deepEqual(parts.tables[0].rows[1].mergedColumnEnds, {4:5,6:7});
  const good = await extractBankStatement({bytes,extension:'.xlsx'},{period:'2026-01'});
  assert.deepEqual(good.errors, []);
  assert.match(good.csvText, /"7\.26","MERGED","","92\.38","CNY"/u);
  page.getCell('I3').value = '金额单位';
  page.getCell('I4').value = '分';
  const conflict = await extractBankStatement({bytes:Buffer.from(await book.xlsx.writeBuffer()),extension:'.xlsx'},{period:'2026-01'});
  assert.deepEqual(conflict.statement.locations, []);
  assert.ok(conflict.errors.some(e => e.code === 'statement_currency_or_unit_unsupported' && e.location.row === 4));
});

const tierOwn = '007110235799', tierOther = '004522708166';
const tierHead = ['日期','收入','支出','流水号','余额'];
function accountTiers(page, top, first = '本方账号', second = '对方账号') {
  page.getRow(top).values = ['交易明细',null,null,null,null,first,null,second];
  page.getRow(top+1).values = tierHead;
  page.mergeCells(`A${top}:E${top}`);
  page.mergeCells(`F${top}:G${top+1}`);
  page.mergeCells(`H${top}:I${top+1}`);
}
const tierProof = (number,row) => ({digest:statementAccountDigest(number),location:{sheet:'明细',row}});
async function tierResult(book,options = {}) {
  return extractBankStatement({bytes:Buffer.from(await book.xlsx.writeBuffer()),extension:'.xlsx'}, {period:'2026-01',...options});
}

test('跨行表头的本方账号按原物理列逐笔核对，后笔异号、掩码、数值和真空白各自取证', async () => {
  const book = new ExcelJS.Workbook(), page = book.addWorksheet('明细');
  page.addRow(['金额单位','人民币元']);
  accountTiers(page,2);
  page.getRow(4).values=['2026-01-12',83.74,null,'TIER-1',1083.74,null,tierOwn,tierOther];
  page.getRow(5).values=['2026-01-13',null,319.86,'TIER-2',763.88,tierOther,null,null,'****5799'];
  const different = await tierResult(book);
  assert.deepEqual(different.errors,[]);
  assert.deepEqual(different.statement.accountNumbers,[tierProof(tierOwn,4),tierProof(tierOther,5)]);
  for (const invalid of ['****5799',7110235799]) {
    page.getCell('F5').value=invalid;
    const masked=await tierResult(book);
    assert.ok(masked.errors.some(e => e.code==='statement_bank_account_unverified' && e.location.row===5));
    assert.deepEqual(masked.statement.accountNumbers,[tierProof(tierOwn,4)]);
  }
  page.getCell('G4').value=null;
  page.getCell('F5').value=tierOther;
  const sparse=await tierResult(book);
  assert.deepEqual(sparse.errors,[]);
  assert.deepEqual(sparse.statement.accountNumbers,[tierProof(tierOther,5)]);
  page.getCell('F5').value=null;
  const missing=await tierResult(book);
  assert.deepEqual(missing.errors,[]);
  assert.equal(missing.statement.accountNumbers,undefined);
  page.getCell('F2').value='关联方账号';
  page.getCell('G5').value=tierOther;
  const unclear=await tierResult(book);
  assert.ok(unclear.errors.some(e => e.code==='statement_bank_account_unverified' && e.location.row===5));
  assert.equal(unclear.statement.accountNumbers,undefined);
});

test('重复的双行表头按新的本方与对手列重建，普通表头终止前一段的账号列',async () => {
  const book=new ExcelJS.Workbook(),page=book.addWorksheet('明细');
  page.addRow(['金额单位','人民币元']);
  accountTiers(page,2);
  page.getRow(4).values=['2026-01-12',83.74,null,'PART-1',1083.74,null,tierOwn,tierOther];
  accountTiers(page,6,'对方账号','本方账号');
  page.getRow(8).values=['2026-01-13',null,319.86,'PART-2',763.88,'****8166',null,null,tierOther];
  page.getRow(9).values=[...tierHead,'对方账号'];
  page.getRow(10).values=['2026-01-14',1.25,null,'PART-3',765.13,'****8166',null,null,'****5799'];
  const result=await tierResult(book);
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(result.statement.accountNumbers,[tierProof(tierOwn,4),tierProof(tierOther,8)]);
  assert.deepEqual(result.statement.locations.map(loc=>loc.row),[4,8,10]);
});

test('同一印刷矩形覆盖到的每个表头都核对该列，选择后一个表头也不能跳过本方号',async () => {
  const book=new ExcelJS.Workbook(), cover=book.addWorksheet('封面'), page=book.addWorksheet('明细');
  cover.getCell('F1').value='本方账号';
  cover.mergeCells('F1:G4');
  page.getRow(1).values=['金额单位','人民币元'];
  page.getCell('F2').value='本方账号';
  page.getRow(3).values=tierHead;
  page.getRow(5).values=tierHead;
  page.getRow(7).values=['2026-01-13',null,319.86,'SECOND',763.88,'****8166',tierOther];
  page.mergeCells('F2:F6');
  const raw=await readBankExcelTables(Buffer.from(await book.xlsx.writeBuffer()),'.xlsx',{sheet:'明细'});
  assert.deepEqual(raw.tables[0].rows.find(row=>row.location.row===2).mergedRowEnds,{5:6});
  for (const options of [{sheet:'明细'},{sheet:'明细',headerRow:5}]) {
    page.getCell('F7').value='****8166';
    const masked=await tierResult(book,options);
    assert.ok(masked.errors.some(e=>e.code==='statement_bank_account_unverified' && e.location.row===7));
    page.getCell('F7').value=tierOther;
    const different=await tierResult(book,options);
    assert.deepEqual(different.errors,[]);
    assert.deepEqual(different.statement.accountNumbers,[tierProof(tierOther,7)]);
    page.getCell('F7').value=null;
    page.getCell('G7').value='****8166';
    const outside=await tierResult(book,options);
    assert.deepEqual(outside.errors,[]);
    assert.equal(outside.statement.accountNumbers,undefined);
  }
});

test('交易原值横向合并时完整本方格正常取证，同一格跨本方和对手时两种左右顺序都拒绝',async () => {
  for (const otherFirst of [false,true]) {
    const book=new ExcelJS.Workbook(),page=book.addWorksheet('明细');
    page.addRow(['金额单位','人民币元']);
    accountTiers(page,2,otherFirst?'对方账号':'本方账号',otherFirst?'本方账号':'对方账号');
    page.getRow(4).values=['2026-01-12',83.74,null,'MERGE-1',1083.74];
    page.getRow(5).values=['2026-01-13',null,319.86,'MERGE-2',763.88];
    page.getCell(otherFirst?'H4':'F4').value=tierOwn;
    page.mergeCells(otherFirst?'H4:I4':'F4:G4');
    page.mergeCells('G5:H5');
    const normal=await tierResult(book);
    assert.deepEqual(normal.errors,[]);
    assert.deepEqual(normal.statement.accountNumbers,[tierProof(tierOwn,4)]);
    for (const value of [tierOther,'****8166']) {
      page.getCell('G5').value=value;
      const result=await tierResult(book);
      assert.ok(result.errors.some(e=>e.code==='statement_bank_account_unverified' && e.location.row===5));
      assert.deepEqual(result.statement.accountNumbers,[tierProof(tierOwn,4)]);
    }
  }
});

test('跨行的通用账号只采用同列印刷的本方、对手或待定分组',async () => {
  const book=new ExcelJS.Workbook(),page=book.addWorksheet('明细');
  page.addRow(['金额单位','人民币元']);
  page.getCell('A2').value='户名';
  page.getCell('B2').value='合成甲公司';
  page.getCell('F2').value='对手方信息';
  page.getCell('A3').value='交易明细';
  page.getCell('F3').value='账号';
  page.getRow(4).values=tierHead;
  page.getRow(5).values=['2026-01-13',null,319.86,'GROUP',763.88,null,tierOther];
  page.mergeCells('F2:G2');
  page.mergeCells('A3:E3');
  page.mergeCells('F3:G4');
  const raw=await readBankExcelTables(Buffer.from(await book.xlsx.writeBuffer()),'.xlsx');
  assert.deepEqual(raw.tables[0].rows.find(row=>row.location.row===3).mergedRowEnds,{5:4});
  const other=await tierResult(book);
  assert.deepEqual(other.errors,[]);
  assert.equal(other.statement.accountNumbers,undefined);
  page.getCell('F2').value='本方信息';
  const own=await tierResult(book);
  assert.deepEqual(own.errors,[]);
  assert.deepEqual(own.statement.accountNumbers,[tierProof(tierOther,5)]);
  page.getCell('F2').value='关联方信息';
  const unclear=await tierResult(book);
  assert.ok(unclear.errors.some(e=>e.code==='statement_bank_account_unverified' && e.location.row===5));
  assert.equal(unclear.statement.accountNumbers,undefined);
  page.unMergeCells('F2:G2');
  page.getCell('F2').value='对手方信息';
  const uncovered=await tierResult(book);
  assert.ok(uncovered.errors.some(e=>e.code==='statement_bank_account_unverified' && e.location.row===5));
  assert.equal(uncovered.statement.accountNumbers,undefined);
  page.getCell('F2').value='本方信息';
  page.getCell('G2').value='对手方信息';
  page.getCell('F5').value=tierOwn;
  const both=await tierResult(book);
  assert.deepEqual(both.errors,[]);
  assert.deepEqual(both.statement.accountNumbers,[tierProof(tierOwn,5)]);
});

test('流水号与本方账号共用交易原值时拒绝，其他独立业务列的合并仍可读取',async () => {
  const book=new ExcelJS.Workbook(),page=book.addWorksheet('明细');
  page.getRow(1).values=['金额单位','人民币元'];
  page.getCell('F2').value='本方账号';
  page.getRow(3).values=['日期','收入','支出','余额','流水号',null,'摘要','渠道名称'];
  page.getRow(4).values=['2026-01-12',83.74,null,1083.74,'TX-1',tierOwn,'合成摘要'];
  page.getRow(5).values=['2026-01-13',null,319.86,763.88,tierOwn];
  page.mergeCells('F2:F3');
  page.mergeCells('G4:H4');
  page.mergeCells('E5:F5');
  const crossed=await tierResult(book);
  assert.ok(crossed.errors.some(e=>e.code==='statement_bank_account_unverified' && e.location.row===5));
  assert.deepEqual(crossed.statement.accountNumbers,[tierProof(tierOwn,4)]);
  page.unMergeCells('E5:F5');
  const separate=await tierResult(book);
  assert.deepEqual(separate.errors,[]);
  assert.deepEqual(separate.statement.accountNumbers,[tierProof(tierOwn,4)]);
  assert.deepEqual(separate.statement.locations.map(loc=>loc.row),[4,5]);
});

test('纵向矩形角色分别覆盖自己的资料行和右侧字段，账号及外币原值均不复制', async () => {
  const book = new ExcelJS.Workbook(), page = book.addWorksheet('矩形资料');
  page.addRows([['银行流水'],['本表金额单位','人民币元'],
    ['对手方信息',null,'户名','合成乙','本方信息',null,'户名','合成甲'],
    [null,null,'账号','009264831789',null,null,'账号','006058971234'],
    [null,null,'币种','美元',null,null,'币种','人民币元'],
    ['交易日期','收入','支出','流水号'],['2026-01-20','57.25',null,'RECT']]);
  page.mergeCells('A3:B5');
  page.mergeCells('E3:F5');
  const bytes = Buffer.from(await book.xlsx.writeBuffer());
  const {tables} = await readBankExcelTables(bytes,'.xlsx');
  assert.deepEqual(tables[0].rows[2].mergedColumnEnds,{0:1,4:5});
  assert.deepEqual(tables[0].rows[2].mergedRowEnds,{0:5,4:5});
  assert.deepEqual(tables[0].rows[3].cells,['','','账号','009264831789','','','账号','006058971234']);
  const parsed = await extractBankStatement({bytes,extension:'.xlsx'},{period:'2026-01'});
  assert.deepEqual(parsed.errors,[]);
  assert.deepEqual(parsed.statement.accountNumbers,[{digest:statementAccountDigest('006058971234'),location:{sheet:'矩形资料',row:4}}]);
  assert.match(parsed.csvText,/57\.25/u);
  page.getCell('H5').value = '美元';
  const foreign = await extractBankStatement({bytes:Buffer.from(await book.xlsx.writeBuffer()),extension:'.xlsx'},{period:'2026-01'});
  assert.ok(foreign.errors.some(e => e.code === 'statement_currency_or_unit_unsupported' && e.location.row === 5));
});

test('横向表组下的纵向角色止于相邻分组，另一组原列保留自己的账号', async () => {
  const book = new ExcelJS.Workbook(), page = book.addWorksheet('横纵分组');
  page.addRows([['本表金额单位','人民币元'],['对手方信息',null,null,'本方信息'],
    ['对手方信息','户名','合成乙',null,'户名','合成甲'],
    [null,'账号','009264831789',null,'账号','006058971234'],
    ['交易日期','收入','支出','流水号'],['2026-01-20','57.25',null,'GROUP']]);
  page.mergeCells('A2:C2');
  page.mergeCells('D2:F2');
  page.mergeCells('A3:A4');
  const parsed=await extractBankStatement({bytes:Buffer.from(await book.xlsx.writeBuffer()),extension:'.xlsx'},{period:'2026-01'});
  assert.deepEqual(parsed.errors,[]);
  assert.deepEqual(parsed.statement.accountNumbers,[{digest:statementAccountDigest('006058971234'),location:{sheet:'横纵分组',row:4}}]);
});

test('资料组内空行保留归属，合并的行标题在原矩形末行或交易表头终止', async () => {
  const detail = [['交易日期','收入','支出','流水号'],['2026-01-20','31.62',null,'GAP']];
  const book = new ExcelJS.Workbook(), page = book.addWorksheet('资料');
  page.addRows([['本方账号','006058971234'],['对手方信息'],['户名','合成乙'],[],['币种','美元'],...detail]);
  page.mergeCells('A2:B2');
  const parse = async () => extractBankStatement({bytes:Buffer.from(await book.xlsx.writeBuffer()),extension:'.xlsx'},{period:'2026-01'});
  const gap = await parse();
  assert.deepEqual(gap.errors,[]);
  assert.equal(gap.statement.unitLocation,undefined);
  page.unMergeCells('A2:B2');
  page.getCell('B3').value = '户名';
  page.mergeCells('A2:A3');
  const outside = await parse();
  assert.ok(outside.errors.some(e => e.code === 'statement_currency_or_unit_unsupported' && e.location.row === 5));
  const crossed = new ExcelJS.Workbook(), sheet = crossed.addWorksheet('明细');
  sheet.addRows([['本方账号','006058971234'],['本表金额单位','人民币元'],['对手方信息','户名','合成乙'],
    [null,'交易日期','收入','支出','流水号'],[null,'2026-01-20','31.62',null,'RESET']]);
  sheet.mergeCells('A3:A5');
  const reset = await extractBankStatement({bytes:Buffer.from(await crossed.xlsx.writeBuffer()),extension:'.xlsx'},{period:'2026-01'});
  assert.deepEqual(reset.errors,[]);
  assert.deepEqual(reset.statement.locations,[{sheet:'明细',row:5}]);
});

test('Excel Strict 使用同族工作簿和文档关系，字面值、公式和外部关系与常规工作簿同样处理', async () => {
  const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet('明细');
  sheet.addRows([['本方账号','006058971234'],['本表金额单位','人民币元'],['日期','收入','支出','流水号'],
    ['2026-01-20',26.81,null,'STRICT']]);
  const formula = workbook.addWorksheet('公式');
  formula.getCell('B2').value = {formula:'1+1',result:2};
  const original = Buffer.from(await workbook.xlsx.writeBuffer());
  const normalMain='http://schemas.openxmlformats.org/spreadsheetml/2006/main', strictMain='http://purl.oclc.org/ooxml/spreadsheetml/main';
  const normalRelations='http://schemas.openxmlformats.org/officeDocument/2006/relationships', strictRelations='http://purl.oclc.org/ooxml/officeDocument/relationships';
  const parts=unzipSync(original);
  for (const [name,data] of Object.entries(parts)) {
    if (!/\.(?:xml|rels)$/u.test(name)) continue;
    parts[name]=strToU8(strFromU8(data).replaceAll(normalMain,strictMain).replaceAll(normalRelations,strictRelations)
      .replace(strictRelations+'/extended-properties',strictRelations+'/extendedProperties'));
  }
  const strict=await readBankExcelTables(Buffer.from(zipSync(parts)),'.xlsx');
  assert.deepEqual(strict,await readBankExcelTables(original,'.xlsx'));
  assert.deepEqual(strict.issues,[{code:'statement_excel_formula',location:{sheet:'公式',row:2,column:2}}]);
  for (const [name,from,to] of [
    ['xl/workbook.xml',strictMain,normalMain],['xl/worksheets/sheet1.xml',strictMain,normalMain],['xl/worksheets/sheet2.xml',strictMain,normalMain],
    ['xl/workbook.xml',strictRelations,normalRelations],['xl/_rels/workbook.xml.rels',strictRelations+'/worksheet',normalRelations+'/worksheet'],
    ['xl/_rels/workbook.xml.rels','Target="worksheets/sheet1.xml"','Target="worksheets/sheet1.xml" TargetMode="External"'],
  ]) {
    const value=strFromU8(parts[name]);
    assert.ok(value.includes(from));
    const altered={...parts,[name]:strToU8(value.replace(from,to))};
    await assert.rejects(readBankExcelTables(Buffer.from(zipSync(altered)),'.xlsx',{sheet:'明细'}));
  }
});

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
  assert.deepEqual(table.rows[0].mergedColumnEnds, {0:3});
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

function printLocation(sheet, section, variant) {
  return { sheet, section, variant };
}

async function xlsxWithPrintSettings(headerFooter) {
  const workbook = new ExcelJS.Workbook();
  const table = workbook.addWorksheet('打印测试');
  table.headerFooter = headerFooter;
  table.addRow(['日期', '收入', '支出', '流水号']);
  table.addRow(['2026-01-09', 5.89, null, 'SYN-PRINT']);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

test('XLSX 从真正的打印页眉页脚核对币种、账号与三个分页版本', async () => {
  const sheet = '打印测试';
  const bytes = await xlsxWithPrintSettings({
    differentOddEven: true, differentFirst: true,
    oddHeader: '&L合成&&银行&C金&B额单位：万&KFF0000元&RPage &P of &N',
    oddFooter: '&L本方账号：9999&U8888&U7777',
    evenHeader: '&L金额单位：&C人民币元', evenFooter: '&L次页企业',
    firstHeader: '&"Arial,Bold"首页企业', firstFooter: '&C本方账号：&G',
  });
  const [{ metadata }] = (await readBankExcelTables(bytes, '.xlsx')).tables;
  const entry = (section, variant, cells) => ({ cells, location: printLocation(sheet, section, variant) });
  assert.deepEqual(metadata, [
    entry('printHeader', 'odd', ['合成&银行', '金额单位：万元']),
    entry('printFooter', 'odd', ['本方账号：999988887777']),
    entry('printHeader', 'even', ['金额单位：', '人民币元']),
    entry('printFooter', 'even', ['次页企业']), entry('printHeader', 'first', ['首页企业']),
    entry('printFooter', 'first', ['本方账号：〔未取得的打印字段〕']),
  ]);
  const result = await extractBankStatement({ bytes, extension: '.xlsx' }, { period: '2026-01' });
  assert.deepEqual(result.errors, [
    { code: 'statement_currency_or_unit_unsupported', location: printLocation(sheet, 'printHeader', 'odd') },
    { code: 'statement_bank_account_unverified', location: printLocation(sheet, 'printFooter', 'first') },
  ]);
  assert.deepEqual(result.statement.locations, []);
  assert.deepEqual(result.statement.accountNumbers[0].location, printLocation(sheet, 'printFooter', 'odd'));

  // 未启用分版时，Excel 只打印常规版，留下的偶数页/首页文字不能成为当前账单声明。
  const benign = await xlsxWithPrintSettings({
    oddHeader: '&L合成企业&C金额单位：人民币元', oddFooter: '&R第 &P 页/共 &N 页',
    evenHeader: '&L金额单位：万元', firstFooter: '&C本方账号：999988887777',
  });
  const normal = await extractBankStatement({ bytes: benign, extension: '.xlsx' }, { period: '2026-01' });
  assert.deepEqual(normal.errors, []);
  assert.deepEqual(normal.statement.locations, [{ sheet, row: 2 }]);
  assert.equal(normal.statement.accountNumbers, undefined);
  assert.match(normal.csvText, /"5\.89".*"CNY"/u);
});

test('BIFF8 打印记录保留准确位置、分版及动态字段，不将公司和页码当作声明', async t => {
  // 静态原件由 xlwt 生成，异常单位和账号只写在 HEADER/FOOTER，分版表另带 0x089C 扩展记录。
  const bytes = readFileSync(new URL('./helpers/bank-statement-excel-print.xls', import.meta.url));
  let tables;
  try {
    ({ tables } = await readBankExcelTables(bytes, '.xls'));
  } catch (error) {
    if (error.code !== 'statement_xls_reader_unavailable') throw error;
    return t.skip('本机没有安装 .xls 可选依赖 xlrd');
  }
  const location = (sheet, section, variant = 'all') => printLocation(sheet, section, variant);
  assert.deepEqual(tables[0].metadata, [
    { cells: ['合成银行', '金额单位：万元'], location: location('异常', 'printHeader') },
    { cells: ['本方账号：999988887777'], location: location('异常', 'printFooter') },
  ]);
  assert.deepEqual(tables[3].metadata.map(row => [row.location.variant, row.location.section, row.cells[0]]), [
    ['odd', 'printHeader', '合成银行'], ['even', 'printHeader', '金额单位：万元'],
    ['even', 'printFooter', '本方账号：999988887777'], ['first', 'printHeader', '金额单位：人民币元'],
    ['first', 'printFooter', '本方账号：000011112222'],
  ]);
  assert.deepEqual(tables[4].metadata, [
    { cells: ['合成银行'], location: location('仅首页', 'printHeader') },
    { cells: ['本方账号：000011112222'], location: location('仅首页', 'printFooter', 'first') },
  ]);
  const extract = sheet => extractBankStatement({ bytes, extension: '.xls' }, { period: '2026-01', sheet });
  const unsafe = await extract('异常');
  assert.deepEqual(unsafe.errors, [{ code: 'statement_currency_or_unit_unsupported', location: location('异常', 'printHeader') }]);
  assert.deepEqual(unsafe.statement.accountNumbers[0].location, location('异常', 'printFooter'));
  assert.deepEqual(unsafe.statement.locations, []);
  const dynamic = await extract('动态');
  assert.deepEqual(dynamic.errors, [
    { code: 'statement_currency_or_unit_unsupported', location: location('动态', 'printHeader') },
    { code: 'statement_bank_account_unverified', location: location('动态', 'printFooter') },
  ]);
  const normal = await extract('普通');
  assert.deepEqual(normal.errors, []);
  assert.deepEqual(normal.statement.locations, [{ sheet: '普通', row: 2 }]);
  assert.equal(normal.statement.accountNumbers, undefined);
  assert.match(normal.csvText, /"5\.89".*"CNY"/u);
});

async function xlsxWithFormulaCover(coverValue) {
  const workbook = new ExcelJS.Workbook();
  const cover = workbook.addWorksheet('结单首页');
  cover.addRow(['户名：合成企业']);
  cover.getCell('A2').value = coverValue;
  for (const [name, amount] of [['明细', 1.25], ['公式金额', { formula: '1+0.25', result: 1.25 }]]) {
    const tab = workbook.addWorksheet(name);
    tab.addRow(['日期', '收入', '支出', '流水号']);
    tab.addRow(['2026-01-30', amount, null, 'SYN-COVER']);
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

async function verifyFormulaFiles(extension, unsafeBytes, controlBytes) {
  const coverIssue = { code: 'statement_excel_formula', location: { sheet: '结单首页', row: 2, column: 1 } };
  const amountIssue = { code: 'statement_excel_formula', location: { sheet: '公式金额', row: 2, column: 2 } };
  const { tables, issues } = await readBankExcelTables(unsafeBytes, extension);
  assert.deepEqual(issues, [coverIssue, amountIssue]);
  assert.equal(tables[0].rows[1].cells[0], '');
  assert.equal(tables[2].rows[1].cells[1], '');
  const selected = (bytes, sheet) => extractBankStatement({ bytes, extension }, { period: '2026-01', sheet });
  const cover = await selected(unsafeBytes, '明细');
  assert.deepEqual(cover.errors, [coverIssue]);
  assert.deepEqual(cover.statement.locations, []);
  const plain = await selected(controlBytes, '明细');
  assert.deepEqual(plain.errors, []);
  assert.deepEqual(plain.statement.locations, [{ sheet: '明细', row: 2 }]);
  assert.match(plain.csvText, /"1\.25".*"CNY"/u);
  const formulaAmount = await selected(controlBytes, '公式金额');
  assert.ok(formulaAmount.errors.some(issue => issue.code === amountIssue.code &&
    issue.location.sheet === '公式金额' && issue.location.row === 2 && issue.location.column === 2));
  assert.deepEqual(formulaAmount.statement.locations, []);
}

test('显式选明细仍核对 XLSX 封面公式；万元、缺缓存及伪造的人民币缓存均待核', async () => {
  const formula = '"金额单位：万元"';
  const control = await xlsxWithFormulaCover('金额单位：人民币元');
  for (const result of ['金额单位：万元', '金额单位：人民币元', undefined]) {
    const bytes = await xlsxWithFormulaCover({ formula, result });
    await verifyFormulaFiles('.xlsx', bytes, control);
  }
});

test('BIFF8 封面文本公式和交易金额公式即使带真实缓存仍能定位；字面人民币照常通过', async t => {
  // 两个真实 BIFF8 工作簿只改变首页 A2。负例留有 FORMULA+STRING 文本缓存，金额公式留有数值缓存 1.25。
  const fixture = name => readFileSync(new URL('./helpers/bank-statement-excel-formula-' + name + '.xls', import.meta.url));
  try {
    await verifyFormulaFiles('.xls', fixture('cover'), fixture('control'));
  } catch (error) {
    if (error.code !== 'statement_xls_reader_unavailable') throw error;
    return t.skip('本机没有安装 .xls 可选依赖 xlrd');
  }
});

test('XLSX 数组与模拟运算表的从属格只有数值缓存也不能作为交易金额', async () => {
  const workbook = new ExcelJS.Workbook();
  const tab = workbook.addWorksheet('流水');
  tab.addRow(['日期', '收入', '支出', '流水号']);
  for (const [i, amount] of [1.25, 2.5, 3].entries()) tab.addRow(['2026-01-30', amount, null, 'SYN-' + i]);
  tab.fillFormula('B2:B3', '{1.25;2.50}', [1.25, 2.5], 'array');
  const parts = unzipSync(await workbook.xlsx.writeBuffer());
  const file = 'xl/worksheets/sheet1.xml';
  const xml = strFromU8(parts[file]);
  assert.match(xml, /<c r="B3"><v>2\.5<\/v><\/c>/u);
  for (const type of ['array', 'dataTable']) {
    if (type === 'dataTable') {
      const table = xml.replace(/<f t="array" ref="B2:B3">[^<]*<\/f>/u, '<f t="dataTable" ref="B2:B3" r1="D7"/>');
      assert.notEqual(table, xml);
      parts[file] = strToU8(table);
    }
    const bytes = Buffer.from(zipSync(parts));
    const { tables, issues } = await readBankExcelTables(bytes, '.xlsx');
    assert.deepEqual(issues, [2, 3].map(row => ({ code: 'statement_excel_formula', location: { sheet: '流水', row, column: 2 } })));
    assert.deepEqual(tables[0].rows.slice(1).map(row => row.cells[1]), ['', '', '3']);
    const preview = await extractBankStatement({ bytes, extension: '.xlsx' }, { period: '2026-01' });
    assert.deepEqual(preview.statement.locations, [{ sheet: '流水', row: 4 }]);
    assert.doesNotMatch(preview.csvText, /"1\.25"|"2\.50"/u);
  }
});
