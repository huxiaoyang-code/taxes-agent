import assert from 'node:assert/strict';
import {test} from 'node:test';
import ExcelJS from 'exceljs';
import {statementAccountDigest} from '../server/bank-statement-account.mjs';
import {extractBankStatement, projectStatementTables} from '../server/bank-statement-source.mjs';

const own = '009931660287', other = '005631440509', sheet = '账户流水';
const head = ['日期', '收入', '支出', '流水号'];
const transaction = ['2026-01-19', '45.02', '', 'SYN-CARD'];
const at = row => ({sheet, row});
const proof = (value, row) => ({digest: statementAccountDigest(value), location: at(row)});
const rowsOf = matrix => matrix.map((cells, i) => ({cells, location: at(i + 1)}));
const project = rows => projectStatementTables({tables: [{sheet, rows}]}, {period: '2026-01'});
const preview = metadata => project(rowsOf([...metadata, head, transaction]));

test('按本方与账户标识组合读取封面和逐笔账号，保留文本前导零与声明所在行', () => {
  for (const label of ['本方卡号', '客户银行卡号', '原始完整账户', '本单位开户账号', '账（卡）号',
    '原账户号 / Original Account Number', '開戶帳戶號碼', '戶口號碼', 'A/C No.', 'Our Bank Card Number',
    'Customer Account No.', '本方账号（Account No.）']) {
    const horizontal = preview([[label, other]]);
    assert.deepEqual(horizontal.errors, [], label);
    assert.deepEqual(horizontal.accountNumbers, [proof(other, 1)], label);
    const vertical = preview([[label], [other]]);
    assert.deepEqual(vertical.accountNumbers, [proof(other, 2)], label);
    const column = project(rowsOf([[...head, label], [...transaction, other]]));
    assert.deepEqual(column.errors, [], label);
    assert.deepEqual(column.accountNumbers, [proof(other, 2)], label);
  }
  for (const text of ['本方卡号：' + other, '银行账号 ' + other, '账号（' + other + '）', '我方账号为' + other,
    '银行流水（本方卡号：' + other + '）', '本方卡号：' + other + ' / 金额单位：人民币元',
    '本方银行卡号 ' + other + ' 币种：人民币元', '金额单位：人民币元｜本方账号：' + other]) {
    assert.deepEqual(preview([[text]]).accountNumbers, [proof(other, 1)], text);
  }
});

test('收付与转账双方不能充当结单本方；裸标签、公司名称和客户号不会捏造账号证明', () => {
  for (const label of ['对手方结算账号', '付款人账号', '收款单位卡号', '受款人帳號', '轉入銀行帳號',
    '轉出卡號', 'Counterparty Bank Account Number', 'Beneficiary Account No.', 'Account of Payee', 'From Bank Account']) {
    const docs = [preview([[label, other]]), preview([[label + '：' + other]]),
      project(rowsOf([[...head, label], [...transaction, other]]))];
    for (const doc of docs) {
      assert.deepEqual(doc.errors, [], label);
      assert.deepEqual(doc.accountNumbers, [], label);
    }
  }
  const ordinary = preview([['银行账户基本信息'], ['账户名称', '合成银行卡网络有限公司'], ['Account holder', 'Synthetic Company'],
    ['客户号', other], ['开户行', '合成银行'], ['账号：']]);
  assert.deepEqual(ordinary.errors, []);
  assert.deepEqual(ordinary.accountNumbers, []);
});

test('同组分开的所属方和账号按版面判别，本方换组、跨页和相邻两栏不互串', () => {
  for (const meta of [[['对方', '卡号', other]], [['收款人'], ['卡号'], [other]], [['付款人信息'], ['账号', other]]]) {
    const doc = preview(meta);
    assert.deepEqual(doc.errors, []);
    assert.deepEqual(doc.accountNumbers, []);
  }
  const switched = preview([['付款人资料'], ['账号', other], ['金额单位：人民币元'], ['银行账号', own]]);
  assert.deepEqual(switched.errors, []);
  assert.deepEqual(switched.accountNumbers, [proof(own, 4)]);
  assert.deepEqual(preview([['收款人'], ['本方卡号', own], ['账号', other]]).accountNumbers, [proof(own, 2), proof(other, 3)]);
  const bands = preview([['本方', '对方'], ['卡号', '账号'], [own, other]]);
  assert.deepEqual(bands.errors, []);
  assert.deepEqual(bands.accountNumbers, [proof(own, 3)]);
  const pageRows = [
    {cells: ['对方'], location: {page: 1, line: 1}},
    {cells: ['卡号', own], location: {page: 2, line: 1}},
    {cells: head, location: {page: 2, line: 2}},
    {cells: transaction, location: {page: 2, line: 3}},
  ];
  const pages = projectStatementTables({tables: [{page: 2, rows: pageRows}]}, {period: '2026-01'});
  assert.deepEqual(pages.accountNumbers, [{digest: statementAccountDigest(own), location: {page: 2, line: 1}}]);
  assert.deepEqual(preview([['银行账号', other]]).accountNumbers, [proof(other, 1)]);
});

test('反向排版保留编号的真实位置，相邻两个角色共用一个数值时必须回看原件', () => {
  for (const meta of [[[other,'本方卡号']], [[other],['本方卡号']], [[other+'（本方卡号）']]]) {
    const doc = preview(meta);
    assert.deepEqual(doc.errors, [], JSON.stringify(meta));
    assert.deepEqual(doc.accountNumbers, [proof(other,1)], JSON.stringify(meta));
  }
  for (const meta of [[['对方账号',other,'本方卡号']], [['对方银行账号'],[other],['本方卡号']],
    [['本方账号',other,'对方卡号']], [['来源编号',other,'本方卡号']]]) {
    assert.ok(preview(meta).errors.some(error => error.code === 'statement_bank_account_unverified'),JSON.stringify(meta));
  }
  assert.deepEqual(preview([[other,'对方卡号']]).accountNumbers, []);
  assert.deepEqual(preview([['对方','卡号',other,'我方账号',own,'银行账号',other]]).accountNumbers,
    [proof(own,1),proof(other,1)]);
});

test('遮挡、尾号、数值单元格和无法判定归属的字段必须回看原件', () => {
  for (const metadata of [[['本方卡号：005631****509']], [['账号尾号', '0509']], [['关联方账户', other]],
    [['本方通道卡识别码', other]], [['Account suffix number', '0509']], [['第三方资料'], ['卡号', other]],
    [['本方账号：' + other + ',99887766']]]) {
    const doc = preview(metadata);
    assert.ok(doc.errors.some(error => error.code === 'statement_bank_account_unverified'), JSON.stringify(metadata));
    assert.deepEqual(doc.accountNumbers, []);
  }
  const rows = rowsOf([[...head, '本方卡号'], [...transaction, '5631440509']]);
  rows[1].numericColumns = [4];
  const doc = project(rows);
  assert.deepEqual(doc.errors, [{code: 'statement_bank_account_unverified', location: at(2)}]);
  assert.deepEqual(doc.accountNumbers, []);
});

test('真实 XLSX 显式选择明细时仍能找到封面本方卡号，对手列不能覆盖冲突证据', async () => {
  const book = new ExcelJS.Workbook();
  const cover = book.addWorksheet('结单封面');
  cover.addRows([['银行结单'], ['本方卡号：' + other]]);
  const tab = book.addWorksheet(sheet);
  tab.addRows([['金额单位：人民币元'], [...head, '受款人帐户号码'], [...transaction, own]]);
  const source = {bytes: Buffer.from(await book.xlsx.writeBuffer()), extension: '.xlsx'};
  const doc = await extractBankStatement(source, {sheet, period: '2026-01'});
  assert.deepEqual(doc.errors, []);
  assert.deepEqual(doc.statement.accountNumbers, [{digest: statementAccountDigest(other), location: {sheet: '结单封面', row: 2}}]);
  assert.deepEqual(doc.statement.locations, [at(3)]);
  assert.equal(doc.csvText.includes(other), false);
});
