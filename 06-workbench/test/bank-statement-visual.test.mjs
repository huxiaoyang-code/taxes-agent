import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readBankVisualTables } from '../server/bank-statement-visual.mjs';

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
    const result = reader.readBankVisualTables(readFileSync(join(root, file)), extname(file));
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.tables[0].rows.slice(1).map(r => r.cells), datesAsPrinted(file.endsWith('.jpg')));
  }
});

test('错误后缀、损坏的文档不产生流水', () => {
  assert.throws(() => readBankVisualTables(readFileSync(join(root, 'statement.png')), '.pdf'),
    { code: 'bank_statement_document_invalid' });
  assert.throws(() => readBankVisualTables(Buffer.from('synthetic'), '.jpg'),
    { code: 'bank_statement_document_invalid' });
});
