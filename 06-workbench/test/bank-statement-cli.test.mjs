// 各格式从真实 CLI 读取。批准/取消通过合成终端输入，只使用临时账库。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import ExcelJS from 'exceljs';
import { extractBankStatement, projectStatementTables } from '../server/bank-statement-source.mjs';

const workbench = fileURLToPath(new URL('../', import.meta.url));
const cli = join(workbench, 'scripts', 'bank-reconcile.mjs');
const helpers = join(workbench, 'test', 'helpers');
const python = process.env.FINANCE_PYTHON_PATH || (process.platform === 'win32' ? 'python' : 'python3');
const expected = [['2026-01-08','inflow',9327], ['2026-01-09','outflow',5731]];

function run(program, args, options = {}) {
  const result = spawnSync(program, args, {cwd:workbench, encoding:'utf8', windowsHide:true,
    timeout:150000, maxBuffer:4*1024*1024, env:{...process.env, NODE_NO_WARNINGS:'1'}, ...options});
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function json(args, status = 0, options = {}) {
  const result = run(process.execPath, [cli,...args], options);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return JSON.parse(result.stdout || result.stderr);
}

function snapshot(dbPath) {
  const reader = new DatabaseSync(dbPath, {readOnly:true});
  try {
    const counts = {};
    for (const table of ['bank_transactions','bank_batches','bank_batch_rows','bank_ambiguities','bank_audit_events','audit_operations','vouchers']) {
      counts[table] = reader.prepare('SELECT COUNT(*) n FROM ' + table).get().n;
    }
    const rows = reader.prepare('SELECT txn_date, direction, amount_cents FROM bank_transactions ORDER BY txn_date').all();
    return {counts, rows:rows.map(r => [r.txn_date,r.direction,r.amount_cents])};
  } finally { reader.close(); }
}

const rowsOf = matrix => matrix.map((cells, i) => ({cells, location:{sheet:'流水', row:i+1}}));
test('银行表头和行级待核保留原位置，未达明确方向的金额列不能单独导入', () => {
  const parse = values => projectStatementTables({tables:[{sheet:'流水', rows:rowsOf(values)}]}, {period:'2026-01'});
  assert.equal(parse([['日期','金额'],['2026-01-08','9.27']]).errors[0].code, 'statement_header_ambiguous');
  const ambiguous = parse([['日期','收入','支出'],['2026-01-08','93.27','1.00'],['2026-01-09','','57.31']]);
  assert.equal(ambiguous.errors[0].code,'row_amount_both_sides');
  assert.equal(ambiguous.errors[0].location.row,2);
  assert.equal(ambiguous.locations[0].row,3);
  const denomination = parse([['金额单位：万元'],['日期','收入','支出'],['2026-01-08','93.27','']]);
  assert.equal(denomination.errors[0].code,'statement_currency_or_unit_unsupported');
  const used = parse([['日期','signed amount'],['2026/01/08','+93.27'],['2026-01-09','-57.31']]);
  assert.deepEqual(used.errors, []);
  assert.match(used.csvText, /outflow","57\.31/);
  const layouts = {tables:[
    {sheet:'常规', rows:rowsOf([['日期','收入','支出'],['2026-01-12','1.00','']])},
    {sheet:'另一账户', rows:rowsOf([['记载日','增加','减少'],['2026-01-09','2.00','']])},
  ]};
  assert.throws(() => projectStatementTables(layouts,{period:'2026-01'}), {code:'statement_sheet_ambiguous'});
});

test('币种和计量单位按原件标题、表头及每一行核对', () => {
  const parse = values => projectStatementTables({tables:[{sheet:'流水', rows:rowsOf(values)}]}, {period:'2026-01'});
  const headers = ['日期','收入','支出'];
  const row = ['2026-01-08','1.25',''];
  for (const [values, sourceRow] of [
    [[['中国银行账户交易明细（金额单位：万元）'], headers, row], 1],
    [[['金额单位：人民币（万元）'], headers, row], 1],
    [[['金额单位：（万元）'], headers, row], 1],
    [[['金额单位：人民币 万元'], headers, row], 1],
    [[['中国银行交易明细（万元）'], headers, row], 1],
    [[['本期交易明细 万元'], headers, row], 1],
    [[['金额单位为万元'], headers, row], 1],
    [[['金额单位万元'], headers, row], 1],
    [[['计量单位：分'], headers, row], 1],
    [[['计量单位', '角'], headers, row], 1],
    [[['计量单位'], ['分'], headers, row], 2],
    [[[...headers, '计量单位'], [...row, '分']], 2],
    [[['币种 USD'], headers, row], 1],
    [[['Currency CAD'], headers, row], 1],
    [[['Bank Statement (AED)'], headers, row], 1],
    [[['交易明细（TWD）'], headers, row], 1],
    [[['银行结单 币种：美元'], headers, row], 1],
    [[[...headers,'单位：万元'], row], 1],
    [[[...headers,'金额单位'], [...row,'万元']], 2],
    [[[...headers,'币种'], [...row,'USD']], 2],
  ]) {
    const result = parse(values);
    assert.equal(result.errors[0].code, 'statement_currency_or_unit_unsupported');
    assert.equal(result.errors[0].location.row, sourceRow);
    assert.deepEqual(result.locations, []);
  }
  const yuan = parse([['银行结单（金额单位：人民币（元））'], [...headers,'币种','金额单位'], [...row,'CNY','元']]);
  assert.deepEqual(yuan.errors, []);
  assert.deepEqual(yuan.locations, [{sheet:'流水',row:3}]);
  assert.deepEqual(yuan.unitLocation,{sheet:'流水',row:1});
  for (const note of ['计量单位：人民币元', '银行结单（计量单位：人民币元）']) {
    assert.deepEqual(parse([[note], headers, row]).errors, []);
  }
  const mapped = projectStatementTables({tables:[{sheet:'流水',rows:rowsOf([['日期','收入（万元）','支出（万元）'],row])}]},
    {period:'2026-01',mapping:{columns:{date:'日期', debit:'收入（万元）', credit:'支出（万元）'},amountMode:'debit_credit',currency:'CNY'}});
  assert.equal(mapped.errors[0].code, 'statement_currency_or_unit_unsupported');
  assert.deepEqual(mapped.locations, []);
  for (const currencyHeader of ['交易币种','交易货币','币种（Currency）','币种代码','货币代码','CCY','Currency Code']) {
    const custom = projectStatementTables({tables:[{sheet:'流水',rows:rowsOf([['时点','增加','减少',currencyHeader],[...row,'USD']])}]},
      {period:'2026-01', mapping:{columns:{date:'时点',debit:'增加',credit:'减少'},amountMode:'debit_credit',currency:'CNY'}});
    assert.deepEqual(custom.locations,[]);
    assert.equal(custom.errors[0].code,'statement_currency_or_unit_unsupported');
    assert.equal(custom.errors[0].location.row,2);
  }
  const repeated = parse([headers,row,[...headers,'（万元）'],row]);
  assert.equal(repeated.errors[0].location.row,3);
  assert.deepEqual(repeated.locations,[{sheet:'流水',row:2}]);
  const bare = parse([['现金管理明细（人民币元）'],['单位名称：合成企业'],['单笔超过10万元需提供附单'],headers,row]);
  assert.deepEqual(bare.errors,[]);
  assert.deepEqual(bare.locations,[{sheet:'流水',row:5}]);
  assert.equal(parse([[...headers,'收支方向'],[...row,'收入']]).errors[0].code, 'statement_header_ambiguous');
  assert.equal(parse([[...headers,'借贷标志'],[...row,'借']]).errors[0].code, 'statement_header_ambiguous');
  for (const label of ['收入','支出','借']) {
    const extraDirection = projectStatementTables({tables:[{sheet:'流水',rows:rowsOf([['日期','收入','支出','方向'],[...row,label]])}]},
      {period:'2026-01',mapping:{columns:{date:'日期',debit:'收入',credit:'支出'},amountMode:'debit_credit',currency:'CNY'}});
    assert.deepEqual(extraDirection.errors.map(issue => issue.code), label === '收入' ? [] : ['statement_direction_conflict']);
  }
});

test('只有原件上的人民币元声明能免除补核，空白、对方资料及列映射都不能代替', () => {
  const parse = values => projectStatementTables({tables:[{sheet:'流水', rows:rowsOf(values)}]}, {period:'2026-01'});
  const head = ['日期','收入','支出'];
  const line = ['2026-01-08','8.19',''];
  for (const matrix of [
    [head,line],
    [[...head,'金额单位'],[...line,'']],
    [[...head,'币种'],[...line,'CNY'],['2026-01-09','','5.10','']],
    [[...head,'摘要'],[...line,'对方付款备注：金额单位人民币元']],
    [['对方账户币种：人民币'],head,line],
    [['手续费币种：CNY'],head,line],
    [['账号：'],head,line],
  ]) {
    const result = parse(matrix);
    assert.deepEqual(result.errors, []);
    assert.equal(result.unitLocation, undefined);
    assert.deepEqual(result.accountNumbers, []);
  }
  for (const [matrix, row] of [
    [[['币种：人民币'],head,line], 1],
    [[['金额单位','人民币元'],head,line], 1],
    [[['金额单位'],['人民币元'],head,line], 2],
    [[['结单（CNY）'],head,line], 1],
    [[['日期','收入（元）','支出（元）'],line], 1],
    [[[...head,'币种'],[...line,'CNY'],['2026-01-09','','5.10','人民币元']], 2],
  ]) {
    const result = parse(matrix);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.unitLocation, {sheet:'流水',row});
  }
  const vertical = parse([['本方账号','币种'],['001145671234','人民币元'],head,line]);
  assert.deepEqual(vertical.errors,[]);
  assert.deepEqual(vertical.unitLocation,{sheet:'流水',row:2});
  assert.deepEqual(vertical.accountNumbers.map(item=>item.location),[{sheet:'流水',row:2}]);
});

test('换算标签、尾注或逐笔换算列须有可核实的等值声明', () => {
  const head = ['日期','收入','支出'];
  const txn = ['2026-01-08','34.89',''];
  const label = '单位换算', identity = '1个显示单位 = 1元', scaled = '100格 = 1元';
  for (const [detail, expectedRow, direct] of [
    [[[label],head,txn], 2, false],
    [[[label],[scaled],head,txn], 3, false],
    [[head,txn,[label,scaled]], 4, false],
    [[head,txn,[label],[scaled]], 5, false],
    [[head,txn,[label]], 4, false],
    [[[...head,label],txn], 3, false],
    [[[...head,label],[...txn,scaled]], 3, false],
    [[[label],[identity],head,txn], 3, true],
    [[head,txn,[label],[identity]], 5, true],
    [[[...head,label],[...txn,identity]], 3, true],
  ]) {
    const rows = rowsOf([['币种：人民币'],...detail]);
    const result = projectStatementTables({tables:[{sheet:'流水',rows}]}, {period:'2026-01'});
    if (direct) {
      assert.deepEqual(result.errors,[]);
      assert.deepEqual(result.unitLocation,{sheet:'流水',row:expectedRow});
      assert.equal(result.locations.length,1);
    } else {
      assert.deepEqual(result.errors.map(issue => [issue.code,issue.location.row]),[['statement_currency_or_unit_unsupported',expectedRow]]);
      assert.deepEqual(result.locations,[]);
    }
  }
});

test('回执优先指向实际金额单位，并只在每笔都有单位时引用逐笔证据', () => {
  const parse = values => projectStatementTables({tables:[{sheet:'流水', rows:rowsOf(values)}]}, {period:'2026-01'});
  const meta = [['本方账号','006058971234'], ['币种','人民币']];
  const head = ['交易日期','收入','支出','余额','流水号'];
  const txn = ['2026-01-21','43.75','','593.75','SOURCE-1'];
  for (const [detail, row] of [
    [[[...head,'金额单位'], [...txn,'元']], 4],
    [[['交易日期','收入（元）','支出（元）','余额（元）','流水号'],txn], 3],
    [[[...head,'金额单位'], [...txn,'元'], ['2026-01-22','','12.00','581.75','SOURCE-2','']], 2],
    [[[...head,'币种'], [...txn,'CNY']], 2],
  ]) {
    const result = parse([...meta,...detail]);
    assert.deepEqual(result.errors,[]);
    assert.deepEqual(result.unitLocation,{sheet:'流水',row});
  }
});

test('图片小数点缺失、分段或小数位不足都需要对照原件输入，保留原读数', () => {
  for (const observed of ['9327', '93 27', '93.', '93.2']) {
    const tables = [{page:1, rows:[
      {cells:['日期', '收入', '支出'], location:{page:1, line:1, ocr:true}},
      {cells:['2026-01-08', observed, ''], location:{page:1, line:2, ocr:true}},
    ]}];
    const options = {period:'2026-01'};
    const before = projectStatementTables({tables}, options);
    assert.deepEqual(before.errors.map(issue => [issue.code, issue.observed]), [['statement_ocr_amount_review', observed]]);
    assert.deepEqual(before.locations, []);
    const after = projectStatementTables({tables}, options, new Map([['1/2/debit', '93.27']]));
    assert.deepEqual(after.errors, []);
    assert.deepEqual(after.locations[0].verifiedAmounts, [{field:'debit', observed, confirmed:'93.27'}]);
    assert.match(after.csvText, /"inflow","93\.27"/);
  }
});

test('Excel 声明人民币的显示格式可作单位依据，单独的地区或货币符号仍然待核', async () => {
  const confirmed = ['0.00"人民币元"', '[$CNY-en-US]0.00', '[$¥-804]#,##0.00'];
  for (const format of [...confirmed,'[$-804]0.00','"¥"0.00','0.00;(0.00);"-";"CNY "@']) {
    const book = new ExcelJS.Workbook();
    const tab = book.addWorksheet('原始流水');
    tab.addRows([['日期','收入','支出'],['2026-01-08',8.19,null]]);
    tab.getCell('B2').numFmt = format;
    const bytes = Buffer.from(await book.xlsx.writeBuffer());
    const result = await extractBankStatement({bytes,extension:'.xlsx'}, {period:'2026-01'});
    assert.deepEqual(result.errors,[],format);
    assert.deepEqual(result.statement.unitLocation,confirmed.includes(format) ? {sheet:'原始流水',row:2} : undefined,format);
  }
});

test('结单标题计量说明按人民币元正向核对，外币本名、分角及未知计量注记不能签发', () => {
  const results = title => projectStatementTables({tables:[{sheet:'流水',rows:rowsOf([[title],['日期','收入','支出'],['2026-01-08','8.19','']])}]}, {period:'2026-01'});
  const tokens = new Set(['澳元','瑞士法郎','纽元','分','角','厘','cents','每百元','未知单位']);
  const names = ['zh-CN','zh-TW','en'].map(locale => new Intl.DisplayNames(locale,{type:'currency'}));
  for (const code of Intl.supportedValuesOf('currency')) {
    if (code === 'CNY') continue;
    tokens.add(code);
    for (const name of names) tokens.add(name.of(code));
  }
  for (const token of tokens) {
    const result = results(`银行交易明细（${token}）`);
    assert.deepEqual(result.locations, [], token);
    assert.equal(result.errors[0].code, 'statement_currency_or_unit_unsupported', token);
    assert.equal(result.errors[0].location.row, 1, token);
  }
  for (const title of ['交易明细 澳元','Bank Statement - Swiss franc','银行流水 分','Bank Statement - usd']) {
    assert.deepEqual(results(title).locations, [], title);
  }
  for (const note of ['澳元','瑞士法郎','分','自定义单位']) {
    const name = `收入（${note}）`;
    const manual = projectStatementTables({tables:[{sheet:'流水',rows:rowsOf([['日期',name,'支出'],['2026-01-08','8.19','']])}]},
      {period:'2026-01',mapping:{columns:{date:'日期',debit:name,credit:'支出'},amountMode:'debit_credit',currency:'CNY'}});
    assert.deepEqual(manual.locations,[],name);
  }
  for (const note of ['人民币元','元','CNY','电子版','广州分行','2026-01','含摘要']) {
    assert.deepEqual(results(`银行交易明细（${note}）`).errors, [], note);
  }
});

test('同一合成流水的 Excel、PDF 和照片经真实入口预览、确认和重试', {timeout:360000}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'bank-statement-cli-'));
  const dbPath = join(root, 'workbench.db');
  try {
    const fixtures = run(python, [join(helpers,'bank-statement-visual-fixtures.py'), root]);
    assert.equal(fixtures.status,0,fixtures.stderr);
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('银行流水');
    sheet.addRows([['交易日期','收入','支出','流水号'],['2026-01-08',93.27,null,'A1001'],['2026-01-09',null,57.31,'A1002']]);
    await book.xlsx.writeFile(join(root,'statement.xlsx'));
    const xls = run(python, ['-c', [
      'import sys,xlwt', 'w=xlwt.Workbook()', "s=w.add_sheet('银行流水')",
      "rows=[['交易日期','收入','支出','流水号'],['2026-01-08',93.27,'','A1001'],['2026-01-09','',57.31,'A1002']]",
      'for i,row in enumerate(rows):', '    for j,value in enumerate(row): s.write(i,j,value)',
      'w.save(sys.argv[1])',
    ].join('\n'), join(root,'statement.xls')]);
    assert.equal(xls.status,0,xls.stderr);
    json(['init-db','--db',dbPath]);
    process.env.WORKBENCH_DATA_DIR = root;
    const {createAccountSet} = await import('../server/accounting.mjs');
    const account = createAccountSet({enterprise:{enterpriseKey:'SYNTHETIC-STATEMENT-CLI'},name:'合成银行核对',start_period:'2026-01'});
    const extra = createAccountSet({enterprise:{enterpriseKey:'SYNTHETIC-STATEMENT-DECIMALS'},name:'合成小数核对',start_period:'2026-01'});
    const {db} = await import('../server/db.mjs');
    db.close();
    const args = ['--db',dbPath,'--account-set',String(account.id),'--bank-account','BANK01','--source','STMT'];
    const otherArgs = ['--db',dbPath,'--account-set',String(extra.id),'--bank-account','BANK01','--source','STMT'];
    json(['account-register',...args,'--gl-code','1002','--number','001145671234']);
    json(['account-register',...otherArgs,'--gl-code','1002','--number','002267891234']);
    const baseline = snapshot(dbPath);
    const files = ['statement.xlsx','statement.pdf','statement.png','statement.xls','statement.jpg','statement-scan.pdf'];
    const input = file => [...args,'--period','2026-01','--statement',join(root,file)];
    const headers = ['日期','收入','支出','流水号'];
    const transaction = ['2026-01-08',93.27,null,'A1001'];
    async function workbookPreview(name, rows, expectedCode, moneyFormat, {cover, selected, headerFooter, expectedSection, sheetName = '原始流水', expectedSheet = sheetName} = {}) {
      const workbook = new ExcelJS.Workbook();
      if (cover) workbook.addWorksheet('首页').addRows(cover);
      const worksheet = workbook.addWorksheet(sheetName);
      worksheet.addRows(rows);
      if (headerFooter) Object.assign(worksheet.headerFooter, headerFooter);
      if (moneyFormat) worksheet.getCell('B2').numFmt = moneyFormat;
      await workbook.xlsx.writeFile(join(root,name));
      const review = json(['import-preview',...input(name),...(selected ? ['--sheet',selected] : [])],expectedCode ? 3 : 0);
      if (expectedCode) {
        assert.equal(review.ok,false,name);
        assert.equal(review.confirmDigest,null,name);
        assert.ok(review.errors.some(error => error.code === expectedCode && error.location.sheet === expectedSheet &&
          (!expectedSection || error.location.section === expectedSection)),name);
      } else {
        assert.equal(review.ok,true,name);
        assert.equal(review.rows[0].amountCents,9327,name);
      }
    }
    await workbookPreview('万元标题.xlsx',[['银行交易明细（金额单位：万元）'],headers,transaction],'statement_currency_or_unit_unsupported');
    await workbookPreview('标题仅万元.xlsx',[['中国银行交易明细（万元）'],headers,transaction],'statement_currency_or_unit_unsupported');
    for (const note of ['澳元','瑞士法郎','分']) {
      await workbookPreview('标题声明'+note+'.xlsx',[[`银行交易明细（${note}）`],headers,['2026-01-08',8.19,null,'SYN-UNIT']], 'statement_currency_or_unit_unsupported');
    }
    await workbookPreview('表头省略冒号.xlsx',[['币种 USD'],headers,transaction],'statement_currency_or_unit_unsupported');
    await workbookPreview('第二段单位.xlsx',[headers,transaction,[...headers,'（万元）'],['2026-01-09',null,1.25,'A1002']],'statement_currency_or_unit_unsupported');
    await workbookPreview('万元逐行.xlsx',[[...headers,'金额单位'],[...transaction,'万元']],'statement_currency_or_unit_unsupported');
    await workbookPreview('美元格式.xlsx',[headers,transaction],'statement_excel_amount_format','"$"#,##0.00');
    await workbookPreview('本方账号不符.xlsx',[['账号：999988887777'],headers,transaction],'statement_bank_account_mismatch');
    await workbookPreview('本方账号省略冒号.xlsx',[['银行账号 9999-8888-7777'],headers,transaction],'statement_bank_account_mismatch');
    await workbookPreview('银行账户标题.xlsx',[['银行账户：999988887777'],headers,transaction],'statement_bank_account_mismatch');
    for (const [i,accountLine] of ['开户账号：999988887777','开户行：中国合成银行｜本方账号：999988887777','本方账 号：999988887777'].entries()) {
      await workbookPreview(`本方账号排版${i}.xlsx`,[[accountLine],headers,transaction],'statement_bank_account_mismatch');
    }
    await workbookPreview('开户账号逐行.xlsx',[[...headers,'开户账号'],[...transaction,'999988887777']],'statement_bank_account_mismatch');
    await workbookPreview('表名单位.xlsx',[headers,transaction],'statement_currency_or_unit_unsupported',undefined,
      {sheetName:'银行流水（USD）',selected:'银行流水（USD）',expectedSection:'sheetName'});
    await workbookPreview('本方账号遮挡.xlsx',[['账号：********1234'],headers,transaction],'statement_bank_account_unverified');
    await workbookPreview('本方分列.xlsx',[[...headers,'本方银行账号'],[...transaction,'999988887777']],'statement_bank_account_mismatch');
    await workbookPreview('本方账号相符.xlsx',[['本方账号：００１１-４５６７-１２３４'],['Counterparty Bank Account Number 999988887777'],[...headers,'对方账号','金额单位'],[...transaction,'999988887777','元']]);
    await workbookPreview('打印页眉万元.xlsx',[headers,transaction],'statement_currency_or_unit_unsupported',undefined,
      {headerFooter:{oddHeader:'&L金额单位：万元&R第&P页'},expectedSection:'printHeader'});
    await workbookPreview('打印页脚错账号.xlsx',[headers,transaction],'statement_bank_account_mismatch',undefined,
      {headerFooter:{oddFooter:'&L本方账号：999988887777&R第&P页'},expectedSection:'printFooter'});
    await workbookPreview('打印页脚相符.xlsx',[headers,transaction],null,undefined,
      {headerFooter:{oddHeader:'&C金额单位：人民币元',oddFooter:'&L本方账号：001145671234&R第&P页'}});
    for (const selected of [undefined,'原始流水']) {
      const suffix = selected ? '选表.xlsx' : '默认.xlsx';
      await workbookPreview('封面万元'+suffix,[headers,transaction],'statement_currency_or_unit_unsupported',undefined,
        {cover:[['银行流水（万元）']],selected,expectedSheet:'首页'});
      await workbookPreview('封面账号'+suffix,[headers,transaction],'statement_bank_account_mismatch',undefined,
        {cover:[['本方账号','999988887777']],selected,expectedSheet:'首页'});
      await workbookPreview('封面相符'+suffix,[headers,transaction],null,undefined,
        {cover:[['银行流水（人民币元）'],['账号','001145671234']],selected});
    }
    for (const file of ['currency-title.pdf','currency-title.png']) {
      const result = json(['import-preview',...input(file)], 3);
      assert.equal(result.confirmDigest, null);
      assert.ok(result.errors.some(issue => issue.code === 'statement_currency_or_unit_unsupported' && issue.location.page === 1),file);
    }
    assert.deepEqual(snapshot(dbPath),baseline);
    const tty = (file, answer, status = 0, extra = []) => {
      const responses = [['输入完整本方账号','001145671234'],['输入人民币元','人民币元'],['输入 IMPORT',answer]];
      const result = run(python, [join(helpers,'bank-statement-terminal.py'),JSON.stringify(responses),process.execPath,cli,'import',...input(file),...extra]);
      assert.equal(result.status,status,result.stdout + result.stderr);
      assert.match(result.stdout,/93\.27/);
      assert.doesNotMatch(result.stdout,/001145671234/);
    };
    const planFor = new Map();
    for (const file of files) {
      const result = json(['import-preview',...input(file)],3);
      assert.deepEqual(result.rows.map(r => [r.date,r.direction,r.amountCents]),expected,file);
      assert.deepEqual(result.requiredChecks,['bankAccount','yuanUnit'],file);
      assert.equal(result.confirmDigest,null);
      assert.deepEqual(result.rows.map(r=>r.status),['unverified','unverified'],file);
      assert.equal(result.errors.length,0);
      assert.equal(result.statementSha256.length,64);
      assert.ok(result.rows.every(r => /\.xlsx?$/.test(file) ? r.location.sheet === '银行流水' && r.location.row >= 2 : r.location.page === 1 && r.location.line > 0),file);
      const structure = run(process.execPath,[join(workbench,'server','source-read.mjs'),'--kind','bank','--source',join(root,file)]);
      assert.equal(structure.status,0,structure.stderr);
      assert.doesNotMatch(structure.stdout,/93\.27|57\.31|A1001/);
      const layout = JSON.parse(structure.stdout);
      const header = layout.rows.find(row => row.cells.some(cell => cell.type === 'date'));
      assert.ok(header,file);
      const columns = Object.fromEntries(header.cells.map(cell => [cell.type,cell.column]));
      const plan = {kind:'bank',sourceSha256:layout.sourceSha256,table:header.table,headerRow:header.row,columns};
      const path = join(root,file+'.plan.json');
      writeFileSync(path,JSON.stringify(plan));
      planFor.set(file,['--read-plan',path]);
      const planned = json(['import-preview',...input(file),...planFor.get(file)],3);
      assert.deepEqual(planned.rows,result.rows,file);
      assert.deepEqual(planned.requiredChecks,result.requiredChecks,file);
    }
    assert.deepEqual(snapshot(dbPath),baseline);
    const piped = json(['import',...input(files[0])],3,{input:'IMPORT\n'});
    assert.equal(piped.error.code,'statement_confirmation_required');
    tty(files[0],'NO',3);
    assert.deepEqual(snapshot(dbPath),baseline);
    for (const file of files) {
      tty(file,'IMPORT',0,planFor.get(file));
      assert.deepEqual(snapshot(dbPath).rows,expected,file);
      const result = json(['import-preview',...input(file)],3);
      assert.deepEqual(result.requiredChecks,['bankAccount','yuanUnit'],file);
    }
    tty(files[0],'IMPORT');
    const after = snapshot(dbPath);
    assert.deepEqual(after.rows,expected);
    assert.equal(after.counts.bank_batches,6);
    assert.equal(after.counts.vouchers,baseline.counts.vouchers);
    const stored = json(['batches',...args]).batches;
    for(const batch of stored) {
      assert.equal(batch.result.statement.sha256.length,64);
      assert.equal(batch.result.statement.locations.length,2);
      assert.deepEqual(Object.keys(batch.result.statement.operatorChecks).sort(),['bankAccountDigest','yuanUnit']);
      assert.equal(batch.result.statement.operatorChecks.yuanUnit,'CNY');
      assert.doesNotMatch(JSON.stringify(batch.result.statement),/001145671234/u);
    }
    writeFileSync(join(root,'normal.csv'),'本方账号,001145671234\r\n金额单位,人民币元\r\n日期,收入,支出,流水号\r\n2026-01-08,93.27,,A1001\r\n2026-01-09,,57.31,A1002');
    const csvLayout = run(process.execPath,[join(workbench,'server','source-read.mjs'),'--kind','bank','--source',join(root,'normal.csv')]);
    assert.equal(csvLayout.status,0,csvLayout.stderr);
    const csvPlan = join(root,'csv-plan.json');
    writeFileSync(csvPlan,JSON.stringify({kind:'bank',sourceSha256:JSON.parse(csvLayout.stdout).sourceSha256,table:1,headerRow:3,
      columns:{date:1,debit:2,credit:3,refId:4}}));
    const csv = json(['import-preview',...input('normal.csv'),'--read-plan',csvPlan]);
    assert.deepEqual(csv.rows.map(row=>[row.location.row,row.amountCents,row.status]),[[4,9327,'duplicate'],[5,5731,'duplicate']]);
    assert.equal(csv.requiredChecks,undefined);
    const csvImport = run(python,[join(helpers,'bank-statement-terminal.py'),'IMPORT',
      process.execPath,cli,'import',...input('normal.csv'),'--read-plan',csvPlan]);
    assert.equal(csvImport.status,0,csvImport.stdout+csvImport.stderr);
    assert.doesNotMatch(csvImport.stdout,/输入完整本方账号|输入人民币元/);
    const csvBatch = json(['batches',...args]).batches.find(batch=>batch.result.statement.format === 'csv');
    assert.equal(csvBatch.reusedRows,2);
    assert.deepEqual(snapshot(dbPath).rows,expected);
    const imageSource = stored.find(b=>b.result.statement.format === 'png').result.statement;
    assert.equal(imageSource.locations[0].page,1);
    assert.ok(imageSource.locations[0].bbox);
    // 金额来自原件、账号与登记相符，核对时只需最终确认。
    const complete = run(python, [join(helpers,'bank-statement-terminal.py'),'IMPORT',
      process.execPath,cli,'import',...input('打印页脚相符.xlsx')]);
    assert.equal(complete.status,0,complete.stdout + complete.stderr);
    assert.doesNotMatch(complete.stdout,/输入完整本方账号|输入人民币元/);
    const completeBatch = json(['batches',...args]).batches.find(b => b.result.statement.unitLocation?.section === 'printHeader');
    assert.equal(completeBatch.result.statement.operatorChecks,undefined);
    assert.equal(completeBatch.result.statement.accountNumbers[0].location.section,'printFooter');
    assert.deepEqual(snapshot(dbPath).rows,expected);
    const mixed = json(['import-preview',...input(files[0]),'--csv',join(root,'wrong.csv')],3);
    assert.equal(mixed.error.code,'statement_arguments_invalid');
    const integer = [...otherArgs,'--period','2026-01','--statement',join(root,'integer.png')];
    const pending = json(['import-preview',...integer],3);
    assert.equal(pending.ok,false);
    assert.equal(pending.confirmDigest,null);
    assert.deepEqual(pending.errors.map(issue => [issue.code,issue.observed]),[['statement_ocr_amount_review','93']]);
    const beforeInteger = snapshot(dbPath);
    const enter = (flags, amount, accountNumber) => run(python, [
      join(helpers,'bank-statement-terminal.py'),
      JSON.stringify([['两位小数金额',amount],['输入完整本方账号',accountNumber],['输入人民币元','人民币元'],['输入 IMPORT','IMPORT']]),
      process.execPath,cli,'import',...flags,
    ]);
    const verified = enter(integer,'93.00','002267891234');
    assert.equal(verified.status,0,verified.stdout + verified.stderr);
    const storedCheck = json(['batches',...otherArgs]).batches[0].result.statement.locations[0].verifiedAmounts;
    assert.deepEqual(storedCheck,[{field:'debit',observed:'93',confirmed:'93.00'}]);
    assert.equal(snapshot(dbPath).counts.bank_transactions,beforeInteger.counts.bank_transactions+1);
    const riskArgs = input('decimal-risk.png');
    const risk = run(process.execPath,[cli,'import-preview',...riskArgs]);
    const riskReview = JSON.parse(risk.stdout);
    if (!riskReview.errors.length) {
      assert.deepEqual(riskReview.requiredChecks,['bankAccount','yuanUnit']);
      assert.deepEqual(riskReview.rows.map(row=>row.amountCents),[9327]);
    } else {
      assert.equal(riskReview.confirmDigest,null);
      assert.ok(riskReview.errors.length > 0);
      if (riskReview.errors.every(issue => issue.code === 'statement_ocr_amount_review')) {
        const corrected = enter(riskArgs,'93.27','001145671234');
        assert.equal(corrected.status,0,corrected.stdout + corrected.stderr);
        assert.equal(snapshot(dbPath).counts.bank_transactions,beforeInteger.counts.bank_transactions+1);
      }
    }
    // 使用发行自己的白名单冷拷贝。锁定的运行时依赖由已安装的测试环境补上。
    const { inspectReleaseBundle, copyReleaseWhitelist } = await import('../scripts/windows-delivery-check.mjs');
    const sourceBundle = inspectReleaseBundle(resolve(workbench,'..'));
    const installed = copyReleaseWhitelist(sourceBundle,join(root,'release'));
    cpSync(join(workbench,'node_modules'),join(installed.workbenchDir,'node_modules'),{recursive:true});
    const coldCli = join(installed.workbenchDir,'scripts','bank-reconcile.mjs');
    for (const file of ['statement.xls','statement-scan.pdf','statement.png']) {
      const inspect = run(process.execPath,[join(installed.workbenchDir,'server','source-read.mjs'),'--kind','bank',
        '--source',join(root,file),'--plan',planFor.get(file)[1]],{cwd:installed.workbenchDir});
      assert.equal(inspect.status,0,inspect.stderr);
      assert.equal(JSON.parse(inspect.stdout).planValidated,true);
      const output = run(process.execPath,[coldCli,'import-preview',...input(file),...planFor.get(file)],{cwd:installed.workbenchDir});
      assert.equal(output.status,3,output.stdout + output.stderr);
      const coldReview = JSON.parse(output.stdout);
      assert.deepEqual(coldReview.requiredChecks,['bankAccount','yuanUnit']);
      assert.deepEqual(coldReview.rows.map(r=>[r.date,r.direction,r.amountCents]),expected);
    }
    t.diagnostic(JSON.stringify({formats:files, coldBundle:sourceBundle.bundleManifest.schemaVersion,
      expectedTransactions:expected, integerReview:storedCheck, decimalRisk: {ok:riskReview.ok,errors:riskReview.errors}, before:baseline.counts,
      after:after.counts, confirmedBatches:stored.map(b=>({format:b.result.statement.format, sourceLocations:b.result.statement.locations}))}));
  } finally {
    if (dirname(root) === resolve(tmpdir()) && basename(root).startsWith('bank-statement-cli-')) {
      rmSync(root,{recursive:true,force:true,maxRetries:3});
    }
  }
});
