import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readBankVisualTables } from '../server/bank-statement-visual.mjs';
import { projectStatementTables } from '../server/bank-statement-source.mjs';
import { statementAccountDigest } from '../server/bank-statement-account.mjs';

const root = mkdtempSync(join(tmpdir(), 'bank-statement-visual-'));
after(() => rmSync(root, { recursive: true, force: true }));
const fixtures = fileURLToPath(new URL('./helpers/bank-statement-visual-fixtures.py', import.meta.url));
const python = process.env.FINANCE_PYTHON_PATH || (process.platform === 'win32' ? 'python' : 'python3');
const created = spawnSync(python, ['-E', '-P', fixtures, root], { encoding: 'utf8', windowsHide: true });
assert.equal(created.status, 0, created.stderr);
const read = name => readBankVisualTables(readFileSync(join(root, name)), extname(name));
const expected = [['2026-01-08', '93.27', '', 'A1001'], ['2026-01-09', '', '57.31', 'A1002']];
const datesAsPrinted = ocr => expected.map(([date, ...fields]) => [ocr ? date.replaceAll('-', '/') : date, ...fields]);

for (const [name, ocr, unit] of [
  ['statement.pdf', false, 'pt'], ['statement.png', true, 'px'],
  ['statement.jpg', true, 'px'], ['statement-scan.pdf', true, 'pt'],
]) {
  test(name + ' 保留空的收支列和每行原件坐标', () => {
    const { tables, issues } = read(name);
    assert.deepEqual(issues, []);
    assert.equal(tables.length, 1);
    assert.deepEqual(tables[0].rows.slice(1).map(r => r.cells), datesAsPrinted(ocr));
    for (const [i, { location }] of tables[0].rows.entries()) {
      assert.equal(location.page, 1);
      assert.equal(location.line, i + 1);
      assert.equal(location.ocr, ocr);
      assert.equal(location.unit, unit);
      const [left, top, right, bottom] = location.bbox;
      assert.ok(left >= 0 && top >= 0 && right > left && bottom > top);
    }
  });
}

test('跨页表头续用，保留第二页真实来源行', () => {
  const { tables, issues } = read('continued.pdf');
  assert.deepEqual(issues, []);
  assert.equal(tables.length, 2);
  assert.deepEqual(tables[1].rows.at(-1).cells, expected[1]);
  assert.equal(tables[1].rows.at(-1).location.page, 2);
});

test('同时含文字页和扫描页的 PDF 逐页读取', () => {
  const { tables, issues } = read('mixed.pdf');
  assert.deepEqual(issues, []);
  assert.equal(tables.length, 2);
  assert.deepEqual(tables[1].rows.slice(-2).map(r => r.cells), datesAsPrinted(true));
  assert.equal(tables[1].rows.at(-1).location.ocr, true);
});

test('无明确收支列的金额留待复核', () => {
  const result = read('unclear.pdf');
  assert.ok(result.issues.some(issue =>
    issue.code === 'bank_statement_column_unclear' && issue.location.page === 1 && issue.location.line === 2));
});

test('原始难例若不能读回确切金额和流水号，必须定位并拦截', () => {
  const result = read('ambiguous-original.png');
  const rows = result.tables[0].rows.slice(1);
  for (const [i, original] of expected.entries()) {
    if (JSON.stringify(rows[i]?.cells) !== JSON.stringify(original)) {
      assert.ok(result.issues.some(issue => issue.location.page === 1 &&
        issue.location.line === rows[i]?.location.line), '与原件不符的行必须标疑');
    }
  }
});

test('只带发行的 ESM 模块也能读取文本 PDF 与照片', async () => {
  const cold = join(root, '冷拷贝');
  mkdirSync(cold);
  for (const file of ['bank-statement-visual.mjs', 'bank-statement-visual-runtime.mjs']) {
    copyFileSync(fileURLToPath(new URL('../server/' + file, import.meta.url)), join(cold, file));
  }
  const reader = await import(pathToFileURL(join(cold, 'bank-statement-visual.mjs')));
  for (const file of ['statement.pdf', 'statement.jpg']) {
    const result = reader.readBankVisualTables(readFileSync(join(root, file)), extname(file),
      {windowsOcr:'exit 23', mapping:{windowsOcr:'exit 23'}});
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.tables[0].rows.slice(1).map(r => r.cells), datesAsPrinted(file.endsWith('.jpg')));
  }
});

test('文字 PDF 末笔后的完整说明按原文核对计量单位', () => {
  for (const [name, scale] of [['yuan','yuan'], ['cents','cents'], ['usd','US dollars'], ['unknown','widgets']]) {
    const result = read('tail-' + name + '.pdf');
    assert.deepEqual(result.issues, []);
    const note = result.tables[0].rows.at(-1);
    assert.deepEqual(note.cells, ['Note: This statement shows amounts and balances in ' + scale + '.']);
    assert.deepEqual(note.location, {page:1,line:5,bbox:[28,192.31,note.location.bbox[2],208.31],unit:'pt',ocr:false});
    const projected = projectStatementTables(result, {period:'2026-01'});
    assert.equal(projected.accountNumbers[0].digest, statementAccountDigest('006058971234'));
    if (name === 'yuan') {
      assert.deepEqual(projected.errors, []);
      assert.deepEqual(projected.unitLocation, note.location);
      assert.equal(projected.locations[0].line, 4);
      assert.match(projected.csvText, /"819\.00","P53",[^\n]*"2019\.00"/);
    } else {
      assert.ok(projected.errors.some(issue => issue.code === 'statement_currency_or_unit_unsupported' &&
        issue.location.line === 5));
      assert.deepEqual(projected.locations, []);
    }
  }
  const numbered = projectStatementTables(read('tail-page-number.pdf'), {period:'2026-01'});
  assert.deepEqual(numbered.errors, []);
  assert.equal(numbered.unitLocation.line, 5);
});

test('末行有日期、金额或落在右侧交易栏的残行继续逐列待核', () => {
  for (const name of ['amount','date','summary-only']) {
    const result = read('tail-' + name + '.pdf');
    const row = result.tables[0].rows.at(-1);
    assert.equal(row.cells.length, 5);
    const check = projectStatementTables(result, {period:'2026-01'});
    assert.ok(check.errors.some(issue => issue.location.line === 5), name);
  }
});

test('照片和扫描 PDF 的尾注通过双读后按同一规则核对人民币元与分', () => {
  for (const [kind, ext] of [['photo','png'], ['scan','pdf']]) {
    for (const scale of ['yuan','cents']) {
      const result = read('tail-' + kind + '-' + scale + '.' + ext);
      const note = result.tables[0].rows.at(-1);
      const printed = result.tables[0].rows[0].cells.includes('交易日期')
        ? '本表收支金额均以' + (scale === 'yuan' ? '人民币元' : '分') + '为单位'
        : 'Amounts are in ' + scale;
      assert.deepEqual(note.cells, [printed]);
      assert.equal(note.location.page, 1);
      assert.equal(note.location.line, 4);
      assert.equal(note.location.ocr, true);
      assert.ok(note.location.bbox[1] > (kind === 'photo' ? 340 : 170));
      const projected = projectStatementTables(result, {period:'2026-01'});
      if (scale === 'yuan') {
        assert.deepEqual(projected.errors, []);
        assert.equal(projected.locations.length, 2);
      } else {
        assert.ok(projected.errors.some(issue => issue.code === 'statement_currency_or_unit_unsupported' &&
          issue.location.line === 4));
        assert.deepEqual(projected.locations, []);
      }
    }
  }
});

test('扫描附注漏识短词时仍在原位置阻断', () => {
  for (const name of ['tail-photo-short-word.png', 'tail-scan-short-word.pdf']) {
    const result = read(name);
    if (result.tables[0].rows.at(-1).cells[0] !== 'All amounts are shown in yuan') {
      assert.ok(result.issues.some(issue => issue.location.line === 4 &&
        ['bank_statement_ocr_unread','bank_statement_image_metadata_unread','bank_statement_ocr_disagreement'].includes(issue.code)));
    }
  }
});

test('错误后缀、损坏的文档不产生流水', () => {
  assert.throws(() => readBankVisualTables(readFileSync(join(root, 'statement.png')), '.pdf'),
    { code: 'bank_statement_document_invalid' });
  assert.throws(() => readBankVisualTables(Buffer.from('synthetic'), '.jpg'),
    { code: 'bank_statement_document_invalid' });
});

function nativeAmounts(table, reference) {
  assert.deepEqual(table.rows.filter(r => r.cells.includes(reference)).map(r => [r.cells, r.location.ocr]),
    [[['2026-01-30','41.95','',reference], false]]);
}

test('页眉原图声明经同一业务投影拒绝美元，保留原生数字行', () => {
  const result = read('margin-usd.pdf');
  const table = result.tables[0];
  nativeAmounts(table, 'P1');
  assert.deepEqual(result.issues, []);
  const [row] = table.metadata;
  assert.deepEqual(row.cells, ['Currency: USD','Account No: 999988887777']);
  assert.equal(row.location.page, 1);
  assert.equal(row.location.line, 1);
  assert.equal(row.location.ocr, true);
  assert.equal(row.location.unit, 'pt');
  assert.ok(row.location.bbox[1] >= 18 && row.location.bbox[3] <= 68);
  const check = projectStatementTables(result,{period:'2026-01'});
  assert.ok(check.errors.some(e => e.code === 'statement_currency_or_unit_unsupported'));
  assert.equal(check.locations.length, 0);
  assert.equal(check.accountNumbers[0].digest, statementAccountDigest('999988887777'));
});

test('清晰人民币和本方账号通过，页尾的异号保留至账库核对', () => {
  for(const [file, expectedNo, end] of [
    ['margin-cny.pdf','001145671234',false], ['margin-account.pdf','999988887777',true],
  ]) {
    const result = read(file);
    assert.deepEqual(result.issues, []);
    const table = result.tables[0];
    nativeAmounts(table,'P1');
    const check = projectStatementTables(result,{period:'2026-01'});
    assert.deepEqual(check.errors, []);
    assert.equal(check.accountNumbers[0].digest, statementAccountDigest(expectedNo));
    const loc=check.accountNumbers[0].location;
    assert.equal(loc.ocr,true);
    assert.equal(loc.line,end ? 3 : 1);
    assert.equal(loc.bbox[1] > 168,end);
  }
});

test('原图里的计量单位按本页声明核对', () => {
  for(const [file, supported] of [['margin-yuan.pdf',true], ['margin-fen.pdf',false]]) {
    const result=read(file);
    nativeAmounts(result.tables[0],'P1');
    const projected=projectStatementTables(result,{period:'2026-01'});
    if(supported) {
      assert.deepEqual(result.issues, []);
      assert.deepEqual(projected.errors, []);
      assert.equal(projected.locations.length,1);
    } else {
      assert.ok(projected.errors.some(e=>e.code==='statement_currency_or_unit_unsupported' ||
        e.code.startsWith('bank_statement_image_metadata_')));
      assert.ok(projected.errors.every(e=>e.location?.ocr));
    }
  }
});

test('未能完整辨读的图有页边坐标，纯色装饰不阻塞文字表', () => {
  for (const name of ['margin-unread.pdf','margin-fine-print.pdf']) {
    const bad = read(name);
    nativeAmounts(bad.tables[0],'P1');
    assert.ok(bad.issues.some(e=>e.code.startsWith('bank_statement_image_metadata_') &&
      e.location.page===1 && e.location.ocr===true && e.location.bbox[3]<=68));
  }
  const solid = read('margin-decoration.pdf');
  nativeAmounts(solid.tables[0], 'P1');
  assert.deepEqual(solid.issues, []);
  assert.equal(solid.tables[0].metadata?.length??0,0);
});

test('右侧页边图与交易行同高时仍逐字核对，保留原生表体', () => {
  const result = read('margin-side.pdf');
  nativeAmounts(result.tables[0], 'P1');
  assert.deepEqual(result.issues, []);
  const [row] = result.tables[0].metadata;
  assert.deepEqual(row.cells, ['Currency: USD', 'Account No: 999988887777']);
  assert.ok(row.location.bbox[0] >= 650);
  assert.ok(projectStatementTables(result, {period:'2026-01'}).errors.some(
    issue => issue.code === 'statement_currency_or_unit_unsupported' && issue.location.ocr));
});

test('同一张 XObject 印在不同页或换到页尾，声明保留每次出现的位置', () => {
  const result=read('margin-repeated.pdf');
  assert.deepEqual(result.issues,[]);
  assert.equal(result.tables.length,3);
  result.tables.forEach((table,i)=>{
    nativeAmounts(table,'P'+(i+1));
    const [meta]=table.metadata;
    assert.equal(meta.location.page,i+1);
    assert.equal(meta.location.line,i===0?1:3);
    assert.equal(meta.location.ocr,true);
    assert.match(meta.cells.join(' '),i===2?/USD.*999988887777/:/CNY.*001145671234/);
  });
  assert.ok(projectStatementTables(result,{period:'2026-01'}).errors.some(e=>
    e.code==='statement_currency_or_unit_unsupported'&&e.location.page===3));
});
