import assert from 'node:assert/strict';
import {test} from 'node:test';
import ExcelJS from 'exceljs';
import {extractBankStatement, projectStatementTables} from '../server/bank-statement-source.mjs';

const columns = ['日期','收入','支出','流水号','余额'];
const record = ['2026-01-08','819','','UNIT-019','8584'];
function project(note, {currency = '币种：人民币', end = false} = {}) {
  const parts = [['本方账号：009931660287'], ...(currency ? [[currency]] : [])];
  if (!end) parts.push([note]);
  parts.push(columns,record);
  if (end) parts.push([note]);
  const rows = parts.map((cells,i) => ({cells,location:{sheet:'交易明细',row:i+1}}));
  return projectStatementTables({tables:[{sheet:'交易明细',rows}]},{period:'2026-01'});
}

test('币种为人民币时另列的计量附注仍约束发生额和余额，不能发出元口径的流水', () => {
  for (const note of ['说明：本表金额和余额均以分为单位。','注：本表所有金额以美元计。',
    '本表金額及餘額均以萬元為單位。','本结单以人民币万元为列报单位。','本表金额按角列示','金额按元列示；余额按百元列示',
    '本期流水按万元记','币种人民币，记数口径为分','流水按仟元核算','计量口径：未知单位',
    '注：金额以本行内部计量单位列示。','单笔金额超过限额时金额按分记录。','交易数值均为人民币的分','All amounts and balances are in cents.',
    'Note: All figures are expressed in thousands of CNY.','Amounts shown in minor units.',
    'Amounts are reported in US dollars.','Amounts represent hundredths of a yuan.','Amounts are multiplied by 100.']) {
    for (const end of [false,true]) {
      const result = project(note,{end});
      assert.deepEqual(result.locations,[],note);
      assert.ok(result.errors.some(e => e.code === 'statement_currency_or_unit_unsupported' && e.location.row === (end ? 5 : 3)),note);
    }
  }
});

test('从独立附注核实人民币元的实际位置，阈值提示保留原义', () => {
  for (const note of ['说明：本表金额和余额均以人民币元为单位。','所有金额按元列示。',
    '本表金额均以人民币元计。','本期流水按元记','记数口径为人民币元','金额单位为人民币元，注：余额为交易日末余额。',
    'All amounts and balances are in Chinese yuan.','Note: Amounts are expressed in CNY.',
    'All amounts and balances in this statement are expressed in Chinese yuan (CNY).','本表所列收入、支出和余额均以人民币元计列。']) {
    for (const end of [false,true]) {
      const result = project(note,{currency:'',end});
      assert.deepEqual(result.errors,[],note);
      assert.deepEqual(result.unitLocation,{sheet:'交易明细',row:end?4:2},note);
      assert.equal(result.locations.length,1);
    }
  }
  for (const notice of ['单笔超过10万元须提供附单','本期利息已计入本金','请在下一页查看余额的显示明细','本行提供7×24小时自助服务']) {
    const separate = project(notice,{currency:''});
    assert.deepEqual(separate.errors,[]);
    assert.equal(separate.unitLocation,undefined);
  }
  for (const note of ['金额单位：人民币元 本方卡号：009931660287','本方卡号：009931660287 金额单位：人民币元']) {
    const paired = project(note,{currency:''});
    assert.deepEqual(paired.errors,[]);
    assert.deepEqual(paired.unitLocation,{sheet:'交易明细',row:2});
  }
});

test('Excel 明细上下方的真实附注均进入原件预检，发生额和余额同时拦截', async () => {
  for (const [note,end] of [['本表金额和余额均以分为单位。',true],['本表所有金额以美元计。',false]]) {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('交易明细');
    sheet.addRows([['本方账号：009931660287'],['币种：人民币']]);
    if (!end) sheet.addRow([note]);
    sheet.addRows([columns,['2026-01-08',819,null,'UNIT-019',8584]]);
    if (end) sheet.addRow([note]);
    const result = await extractBankStatement({bytes:Buffer.from(await book.xlsx.writeBuffer()),extension:'.xlsx'},{period:'2026-01'});
    assert.deepEqual(result.statement.locations,[]);
    assert.ok(result.errors.some(e=>e.code==='statement_currency_or_unit_unsupported'));
  }
});

test('表格的金额或余额字段和交易对手、手续费各自的币种独立核对', () => {
  const parse = matrix => projectStatementTables({tables:[{sheet:'流水',rows:matrix.map((cells,i) =>
    ({cells, location:{sheet:'流水',row:i+1}}))}]},{period:'2026-01'});
  for (const field of ['收支单位','余额单位','入账金额显示单位','报表单位','Reporting unit','Original amount unit']) {
    const result = parse([[...columns,field],[...record,'分']]);
    assert.deepEqual(result.locations,[],field);
    assert.equal(result.errors[0].code,'statement_currency_or_unit_unsupported');
  }
  const merged = parse([['金额单位','','分'],columns,record]);
  assert.equal(merged.errors[0].code,'statement_currency_or_unit_unsupported');
  const number = parse([['金额单位：人民币元'],['手续费币种','USD'],['对手账户币种：USD'],columns,record]);
  assert.deepEqual(number.errors,[]);
  assert.deepEqual(number.unitLocation,{sheet:'流水',row:1});
  const independent = parse([['手续费币种：USD；本表收支以分计。'],columns,record]);
  assert.deepEqual(independent.locations,[]);
  assert.equal(independent.errors[0].code,'statement_currency_or_unit_unsupported');
});

test('缺日期或金额的交易行不能凭摘要中的计量说明被跳过', () => {
  const cells = [columns,record,['','','','REF','All amounts are in yuan.']];
  for (const visual of [false,true]) {
    const origin = visual ? {page:1} : {sheet:'流水'};
    const rows = cells.map((values,i) => ({cells:values,location:visual ? {...origin,line:i+1} : {...origin,row:i+1}}));
    const result = projectStatementTables({tables:[{...origin,rows}]},{period:'2026-01'});
    assert.equal(result.locations.length,1);
    assert.ok(result.errors.some(issue=>issue.location?.[visual ? 'line':'row']===3));
  }
});
