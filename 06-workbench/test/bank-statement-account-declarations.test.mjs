import assert from 'node:assert/strict';
import {test} from 'node:test';
import ExcelJS from 'exceljs';
import {scopeStatementAccountFields, statementAccountDigest} from '../server/bank-statement-account.mjs';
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
  const sameParty = preview([['付款人资料'], ['账号', other], ['金额单位：人民币元'], ['银行账号', own]]);
  assert.deepEqual(sameParty.errors, []);
  assert.deepEqual(sameParty.accountNumbers, []);
  assert.equal(sameParty.unitLocation, undefined);
  const switched = preview([['付款人资料'], ['账号', other], ['本表金额单位：人民币元'], ['银行账号', own]]);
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

test('结单所属的收款账户核对本方，明确对手不取，混合角色须核实', () => {
  const controls = [['汇入活期账户交易明细'], ['收款人名称：合成收款方'], ['收款人账号：' + other]];
  for (const label of ['本次结单所属收款账户', '本結單所屬收款帳戶', 'Receiving account belonging to this statement',
    '本次结单所属收款账户 (Statement holder’s receiving account)', '本次结单所属收款账户 / Statement holder’s receiving account', '本方收款账号']) {
    const inline = preview([...controls,[label+'：'+other]]);
    assert.deepEqual(inline.errors, [], label);
    assert.deepEqual(inline.accountNumbers, [proof(other,4)], label);
    const horizontal = preview([[label,other]]);
    assert.deepEqual(horizontal.errors, [], label);
    assert.deepEqual(horizontal.accountNumbers, [proof(other,1)], label);
    const vertical = preview([[label],[other]]);
    assert.deepEqual(vertical.errors, [], label);
    assert.deepEqual(vertical.accountNumbers, [proof(other,2)], label);
    const header = project(rowsOf([[...head,label],[...transaction,other]]));
    assert.deepEqual(header.errors, [], label);
    assert.deepEqual(header.accountNumbers, [proof(other,2)], label);
  }
  for (const label of ['本结单的对手方账号','本次结单所属的交易对手方账户','我方的收款人账号','Payee Account',
    'Counterparty of this statement — bank account','本次结单所属的交易对手方收款账户 / Counterparty bank account']) {
    const doc = preview([[label,other]]);
    assert.deepEqual(doc.errors, [], label);
    assert.deepEqual(doc.accountNumbers, [], label);
  }
  for (const label of ['本期结单的关联方账户','本次结单所属第三方收款账号','本方与付款人账号','收款人或本结单所属账户','本结单的收款账户',
    '本次结单所属收款账户 / Counterparty bank account','Payee account / 本次结单所属收款账户','本次结单所属收款账户 / Unidentified party account']) {
    const doc = preview([[label,other]]);
    assert.ok(doc.errors.some(error => error.code === 'statement_bank_account_unverified'), label);
    assert.deepEqual(doc.accountNumbers, [], label);
  }
  assert.deepEqual(preview([['A/C No.',own]]).accountNumbers,[proof(own,1)]);
  assert.deepEqual(preview([['账号/卡号',own]]).accountNumbers,[proof(own,1)]);
  assert.deepEqual(preview([['对手方资料'],['账号/卡号',other]]).accountNumbers,[]);
});

test('币种与账号共用打印的资料分组，交易表头只继承贴在该列的角色', () => {
  const scoped = matrix => scopeStatementAccountFields({sheet,rows:rowsOf(matrix)}).rows;
  const tableHead = [...head,'余额','摘要','币种'];
  const tx = [...transaction,'92.38','销售货款','美元'];
  const group = Array(6).fill('').concat('对手方');
  const data = [['交易明细'],['本方账号：'+own],['对手方信息'],['户名','境外公司'],['币种','美元'],
    ['交易明细'],group,tableHead,tx,['本表金额及余额均以人民币元计。']];
  const original = rowsOf(data), rows = scoped(data);
  assert.deepEqual(rows.map(r=>r.cells),original.map(r=>r.cells));
  assert.deepEqual(rows.map(r=>r.location),original.map(r=>r.location));
  for (const index of [3,4]) assert.deepEqual(rows[index].fieldRoles,['other','other']);
  for (const index of [7,8]) {
    assert.equal(rows[index].fieldRoles?.[6],'other');
    for (let i=0;i<6;i++) assert.equal(rows[index].fieldRoles?.[i],undefined);
  }
  assert.equal(rows[9].fieldRoles?.[0],'own');
  const reset = scoped([['对方资料'],['币种','美元'],tableHead,tx]);
  assert.equal(reset[2].fieldRoles?.[6],undefined);
  assert.equal(reset[3].fieldRoles?.[6],undefined);
  const parallel = scoped([['本方 (Own)','对手方 (Counterparty)'],['币种','币种'],['人民币元','美元']]);
  assert.deepEqual(parallel[1].fieldRoles,['own','other']);
  assert.deepEqual(parallel[2].fieldRoles,['own','other']);
});

test('零散声明和所属组分别定界，保留同一格内并列的本方与对手声明', () => {
  const scoped = matrix => scopeStatementAccountFields({sheet,rows:rowsOf(matrix)}).rows;
  const rows = scoped([['对手方资料'],['对手币种：美元；本表金额单位：人民币元'],
    ['本结单所属收款账户',own],['第三方资料'],['币种','人民币元'],
    ['对手方币种','欧元','本表金额单位','人民币元']]);
  assert.equal(rows[1].fieldRoles?.[0],undefined);
  assert.deepEqual(rows[2].fieldRoles,['own','own']);
  assert.deepEqual(rows[4].fieldRoles,['unclear','unclear']);
  assert.deepEqual(rows[5].fieldRoles,['other','other','own','own']);
  const pages=scopeStatementAccountFields({rows:[
    {cells:['对手方资料'],location:{page:1,line:8}},
    {cells:['币种','人民币元'],location:{page:2,line:1}},
  ]}).rows;
  assert.equal(pages[1].fieldRoles,undefined);
  const print=scopeStatementAccountFields({rows:[],metadata:[
    {cells:['对手方信息'],location:{sheet,section:'printHeader',variant:'odd'}},
    {cells:['币种','人民币元'],location:{sheet,section:'printFooter',variant:'odd'}},
  ]}).metadata;
  assert.equal(print[1].fieldRoles,undefined);
});

test('账户类别与原件印出的账号分别判断，类别标题不把下一段说明误作号码', () => {
  for (const label of ['人民币账户','本金账户','人民币活期存款账户','RMB settlement account']) {
    const doc = preview([[label],['数据说明：本页为已入账流水。'],['本方银行账号',own]]);
    assert.deepEqual(doc.errors,[],label);
    assert.deepEqual(doc.accountNumbers,[proof(own,3)],label);
    assert.deepEqual(preview([[label,other]]).accountNumbers,[proof(other,1)],label);
    assert.deepEqual(preview([[label],[other]]).accountNumbers,[proof(other,2)],label);
    assert.deepEqual(preview([[label+'：'+other]]).accountNumbers,[proof(other,1)],label);
  }
  for (const unit of ['人民币元','美元']) {
    const data = [[unit+'活期存款账户对账单（对方币种：'+(unit==='人民币元'?'USD':'人民币元')+'）']];
    const [row] = scopeStatementAccountFields({rows:rowsOf(data)}).rows;
    assert.equal(row.fieldRoles?.[0],undefined);
  }
});

test('只按印出的合并边界给交易列分组，交易摘要不能改列的归属', () => {
  const groups = ['','','','','','','对手方'];
  const headings = [...head,'余额','摘要','账号','币种','本方币种'];
  const txn = [...transaction,'529.02','付款人',other,'USD','CNY'];
  const original = rowsOf([groups,headings,txn]);
  const {rows} = scopeStatementAccountFields({rows:original.map((r,i)=> i === 0 ? {...r,mergedColumnEnds:{6:7}} : r)});
  for (const r of [rows[1],rows[2]]) {
    assert.equal(r.fieldRoles[6],'other');
    assert.equal(r.fieldRoles[7],'other');
    assert.equal(r.fieldRoles[8],'own');
  }
  const uncertain=scopeStatementAccountFields({rows:original}).rows;
  assert.equal(uncertain[1].fieldRoles[7],'unclear');
  const regular=scopeStatementAccountFields({rows:rowsOf([
    ['日期','收款金额','付款金额','交易后余额','摘要','币种'],[transaction[0],'4.20','','91.72','收款人','USD'],
  ])}).rows;
  assert.equal(regular[0].fieldRoles,undefined);
  assert.equal(regular[1].fieldRoles,undefined);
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

test('本方账号按合并区的右沿或下沿取原值，保留掩码、冲突及原值所在行', () => {
  for (const [lastColumn,lastRow,valueColumn,valueRow] of [
    [1,1,2,1], [0,2,1,1], [0,2,0,3], [1,2,2,1], [1,2,0,3],
    [1,2,2,2], [1,2,1,3],
  ]) {
    for (const printed of [own,other,'******0287','',9931660287]) {
      const label = {cells:['本方账号'], location:at(1),
        ...(lastColumn && {mergedColumnEnds:{0:lastColumn}}), ...(lastRow > 1 && {mergedRowEnds:{0:lastRow}})};
      const rows = [label];
      const source = valueRow === 1 ? label : {cells:[],location:at(valueRow)};
      if (printed !== '') source.cells[valueColumn] = String(printed);
      if (typeof printed === 'number') source.numericColumns = [valueColumn];
      if (source !== label && source.cells.length) rows.push(source);
      const next = Math.max(valueRow,lastRow)+1;
      if (printed === other) rows.push({cells:['我方卡号',own],location:at(next)});
      rows.push({cells:['金额单位','人民币元'],location:at(next+1)},
        {cells:head,location:at(next+2)}, {cells:transaction,location:at(next+3)});
      const doc = project(rows);
      const problem = printed === '******0287' || typeof printed === 'number';
      assert.deepEqual(doc.errors, problem ? [{code:'statement_bank_account_unverified',location:at(valueRow)}] : []);
      const expected = printed === own ? [proof(own,valueRow)] : printed === other ? [proof(other,valueRow),proof(own,next)] : [];
      assert.deepEqual(doc.accountNumbers, expected);
    }
  }
});

test('合并账号标签不跨空格或交易表头借号，对手账号只归对手', () => {
  for (const cells of [['本方账号','','','',other],['本方账号','','对方账号',other],['对手账号','',other]]) {
    const rows = rowsOf([cells,head,transaction]);
    rows[0].mergedColumnEnds = {0:1};
    assert.deepEqual(project(rows).accountNumbers, []);
    assert.deepEqual(project(rows).errors, []);
  }
  const rows = rowsOf([['本方账号'],head,[...transaction,other]]);
  rows[0].mergedColumnEnds = {0:1};
  assert.deepEqual(project(rows).accountNumbers, []);
  assert.deepEqual(project(rows).errors, []);
});

test('同一合并标签旁的多个原值均参加核对，独立声明在自己的字段取值', () => {
  const rows = rowsOf([['本方账号','',own],['','',other],['金额单位','人民币元'],head,transaction]);
  rows[0].mergedColumnEnds = {0:1};
  rows[0].mergedRowEnds = {0:2};
  assert.deepEqual(project(rows).accountNumbers,[proof(own,1),proof(other,2)]);
  rows[1].cells[2] = '******0509';
  assert.deepEqual(project(rows).errors,[{code:'statement_bank_account_unverified',location:at(2)}]);
  rows[0].cells[2] = '对方账号';
  rows[1].cells[2] = other;
  assert.deepEqual(project(rows).accountNumbers,[]);
  assert.deepEqual(project(rows).errors,[]);
  rows[0].cells = ['人民币活期存款账户','',own];
  rows[1].cells = [];
  assert.deepEqual(project(rows).accountNumbers,[proof(own,1)]);
});

test('反向印刷的合并账号仍能找到值的主格，交易表头按本方账号列覆盖的范围核对', () => {
  for (const value of [own,'******0287']) {
    const left = rowsOf([[value,'','本方账号'],head,transaction]);
    left[0].mergedColumnEnds = {0:1,2:3};
    const above = [{cells:[value],location:at(1),mergedRowEnds:{0:2},mergedColumnEnds:{0:1}},
      {cells:['','本方账号'],location:at(3),mergedRowEnds:{1:4}}, {cells:head,location:at(5)},
      {cells:transaction,location:at(6)}];
    const column = rowsOf([[...head,'本方账号'],[...transaction,'',value]]);
    column[0].mergedColumnEnds = {4:5};
    for (const [rows, valueRow] of [[left,1],[above,1],[column,2]]) {
      const result = project(rows);
      assert.deepEqual(result.accountNumbers,value === own ? [proof(own,valueRow)] : []);
      assert.deepEqual(result.errors,value === own ? [] : [{code:'statement_bank_account_unverified',location:at(valueRow)}]);
    }
  }
});

test('本方栏与下行的对方栏分别配对，空白、掩码与完整号保留各自结论', () => {
  for (const printed of ['',own,'******0287']) {
    const rows = rowsOf([['户名','','合成甲公司','本方账号','',printed],['','对方账号','',other],
      ['金额单位','人民币元'],head,transaction]);
    rows[0].mergedColumnEnds = {0:1,3:4,5:6};
    rows[1].mergedColumnEnds = {1:2,3:4};
    const doc = project(rows);
    assert.deepEqual(doc.accountNumbers,printed === own ? [proof(own,1)] : []);
    assert.deepEqual(doc.errors,printed.startsWith('*') ? [{code:'statement_bank_account_unverified',location:at(1)}] : []);
  }
});

test('反向打印的完整账号只受相邻字段约束，同行已配对的户名不占用它', () => {
  for (const printed of [own,'******0287']) {
    const rows = rowsOf([['户名','','合成甲公司','',printed,'','本方账号'],head,transaction]);
    rows[0].mergedColumnEnds = {0:1,2:3,4:5,6:7};
    const doc = project(rows);
    assert.deepEqual(doc.accountNumbers,printed === own ? [proof(own,1)] : []);
    assert.deepEqual(doc.errors,printed === own ? [] : [{code:'statement_bank_account_unverified',location:at(1)}]);
  }
});

test('两个角色争用同一原值且没有独立值栏，不能选作本方证明', () => {
  const side = rowsOf([['','','','本方账号'],['','对方账号','',other],head,transaction]);
  side[0].mergedColumnEnds = {3:4};
  side[1].mergedColumnEnds = {1:2,3:4};
  const reverse = rowsOf([['申报编号','',other,'','本方账号'],head,transaction]);
  reverse[0].mergedColumnEnds = {0:1,2:3,4:5};
  for (const [rows,valueRow] of [[side,2],[reverse,1]]) {
    const doc = project(rows);
    assert.deepEqual(doc.errors,[{code:'statement_bank_account_unverified',location:at(valueRow)}]);
    assert.deepEqual(doc.accountNumbers,[]);
  }
});

test('纵排本方值栏整行留白，横向相邻的对方账号仍只属于对方', async () => {
  const book = new ExcelJS.Workbook(), tab = book.addWorksheet(sheet);
  for (const range of ['A1:A2','B2:B3','A4:A5','B4:B5','A6:A7']) tab.mergeCells(range);
  tab.getCell('A1').value = '户名';
  tab.getCell('A3').value = '合成甲公司';
  tab.getCell('A4').value = '本方账号';
  tab.getCell('B2').value = '对方账号';
  tab.getCell('B4').value = other;
  tab.getCell('A9').value = '金额单位：人民币元';
  tab.getRow(10).values = head;
  tab.getRow(11).values = transaction;
  for (const value of [null,own]) {
    tab.getCell('A6').value = value;
    const result = await extractBankStatement({bytes:Buffer.from(await book.xlsx.writeBuffer()),extension:'.xlsx'},
      {sheet,period:'2026-01'});
    assert.deepEqual(result.errors,[]);
    assert.deepEqual(result.statement.accountNumbers ?? [],value ? [proof(own,6)] : []);
  }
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
