import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
import { inspectInvoiceSource } from '../server/invoice-read-plan.mjs';
import { replayReports } from '../server/material-completeness.mjs';
import { preflightMaterials } from '../server/offline-materials.mjs';

const scope = {enterpriseKey: 'PRIVATE-SYNTHETIC-SALE', accountSetId: 'SYNTH-BOOK', period: '2026-Q4', currency: 'CNY', unit: 'yuan'};
const settings = {role: 'sales', dateFormat: 'YYYY-MM-DD', redSign: 'signed_negative', statusLabels: {blue: ['蓝字'], red: ['红字']}};
const headers = ['购方税号', '发票号码', '税额', '开票日期', '销方识别号', '价税合计', '发票状态', '不含税金额', '原票号码', '原来源版本', 'PRIVATE-HEADER', '发票代码', '原票代码'];
const columns = {buyerKey: 1, number: 2, tax: 3, date: 4, sellerKey: 5, gross: 6, status: 7, net: 8, originalNumber: 9, originalSourceVersion: 10, code: 12, originalCode: 13};
const blue = ['PRIVATE-SYNTHETIC-BUYER', '000019766901', '51.88', '2026-11-08', scope.enterpriseKey, '1781.29', '蓝字', '1729.41', '', '', 'PRIVATE-NOTE\r第二行', '0240', ''];
const red = ['PRIVATE-SYNTHETIC-BUYER', '000019766902', '-51.88', '2026-11-10', scope.enterpriseKey, '-1781.29', '红字', '-1729.41', blue[1], 'a'.repeat(64), 'PRIVATE-REMARK', '0240', '0240'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value));
const csvRow = cells => cells.map(cell => '"' + String(cell).replaceAll('"', '""') + '"').join(',');
const csv = (rows, labels = headers, cover = []) => Buffer.from('\uFEFF' + [...cover, labels, ...rows].map(csvRow).join('\r\n'));
const source = (bytes, extension = '.csv') => ({bytes, extension, sha256: digest(bytes)});
const planFor = (input, headerRow = 1, table = 1) => ({kind: 'invoice', sourceSha256: input.sha256, table, headerRow, columns: {...columns}});
const mapping = (input, readPlan) => ({...settings, format: 'invoice-summary-' + input.extension.slice(1) + '-v1', readPlan});
const cli = (script, args) => {
  const path = script === 'source-read' ? '../server/source-read.mjs' : '../scripts/' + script + '.mjs';
  return spawnSync(process.execPath, [fileURLToPath(new URL(path, import.meta.url)), ...args], {encoding: 'utf8', timeout: 15000});
};
const noRaw = text => assert.doesNotMatch(text, /PRIVATE|SYNTHETIC|00001976690|1729\.41|51\.88|1781\.29|2026-11-08|发票号码|销方识别号|正常合成原票/);
function report(input, readPlan, overrides = {}, bound = scope) {
  return preflightMaterials({scope: bound, sources: [{scope: bound, sourceId: 'sales', kind: 'invoice_' + input.extension.slice(1),
    text: input.bytes.toString(input.extension === '.xlsx' ? 'base64' : 'utf8'), fileSha256: input.sha256, mapping: {...mapping(input, readPlan), ...overrides}}]});
}
function rejected(input, readPlan, code, overrides, bound) {
  const result = report(input, readPlan, overrides, bound);
  assert.equal(result.status, 'rejected');
  assert.equal(result.errors[0].code, code);
  assert.deepEqual(result.records, []);
  noRaw(JSON.stringify(result));
  return result.errors[0];
}
async function workbook(modify) {
  const book = new ExcelJS.Workbook();
  book.addWorksheet('PRIVATE-其他表').addRow([{formula: '1+1', result: 2}]);
  const sheet = book.addWorksheet('正常合成原票');
  sheet.getRow(1).values = ['PRIVATE-合成汇总'];
  sheet.getRow(2).values = ['导出日期', '2026-12-02'];
  sheet.getRow(4).values = headers;
  sheet.getRow(6).values = blue;
  sheet.getRow(9).values = red;
  modify?.(sheet);
  return Buffer.from(await book.xlsx.writeBuffer());
}
function runOk(script, args) {
  const result = cli(script, args);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(result.stderr, '');
  noRaw(result.stdout);
  return result.stdout;
}

test('两种实际原件经结构 CLI、材料预检 CLI 与重放得到同一逐票金额和原位置', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'invoice-read-plan-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const cover = [['PRIVATE-合成汇总\r跨行标题'], ['导出日期', '2026-12-02']];
  const expected = [
    {input: source(csv([blue, red], headers, cover)), table: 1, physical: [5, 7], dataRows: [1, 2]},
    {input: source(await workbook(), '.xlsx'), table: 2, physical: [6, 9], dataRows: [6, 9]},
  ];
  for (const {input, table, physical, dataRows} of expected) {
    const readPlan = planFor(input, 4, table), config = join(dir, 'config.json'), planFile = join(dir, 'plan.json');
    const path = join(dir, 'PRIVATE-原件' + input.extension), out = join(dir, 'report-' + table + '.json');
    writeFileSync(path, input.bytes);
    writeJson(planFile, readPlan);
    const args = ['--kind', 'invoice', '--source', path];
    const view = JSON.parse(runOk('source-read', args));
    assert.equal(view.sourceSha256, digest(readFileSync(path)));
    assert.equal(view.tableCount, table);
    assert.deepEqual(view.rows.find(r => r.table === table && r.row === 4).cells[2], {column: 3, type: 'tax'});
    assert.deepEqual(view.rows.find(r => r.table === table && r.row === 4).cells[10], {column: 11, type: 'text'});
    assert.equal(view.rows.find(r => r.table === table && r.row === physical[0]).cells[1].type, 'number-value');
    if (table === 2) assert.deepEqual(view.unreadableTables, [{table: 1, code: 'xlsx_formula_unsupported'}]);
    const paged = JSON.parse(runOk('source-read', [...args, '--offset', '1', '--limit', '2', '--plan', planFile]));
    assert.equal(paged.planValidated, true);
    assert.deepEqual(paged.rows, view.rows.slice(1, 3));
    assert.equal(paged.nextOffset, 3);
    writeJson(config, {scope, sources: [{scope, sourceId: 'sales', kind: 'invoice_' + input.extension.slice(1), path, mapping: mapping(input, readPlan)}]});
    assert.equal(runOk('offline-materials', ['--config', config, '--output', out]), 'OFFLINE_MATERIALS_PREFLIGHT sources=1 records=2\n');
    const actual = json(out);
    assert.equal(actual.status, 'partial');
    assert.equal(actual.authorizesExecution, false);
    assert.equal(actual.sources[0].fileSha256, readPlan.sourceSha256);
    assert.deepEqual(actual.sources[0].mapping.readPlan, readPlan);
    assert.deepEqual(actual.records.map(r => [r.data.number, r.data.net, r.data.tax, r.data.gross, r.data.status]), [
      ['000019766901', '1729.41', '51.88', '1781.29', 'blue'], ['000019766902', '-1729.41', '-51.88', '-1781.29', 'red'],
    ]);
    assert.deepEqual(actual.records[1].data.correctionOf, {number: blue[1], code: '0240', sourceVersion: 'a'.repeat(64), verification: 'not_verified'});
    assert.deepEqual(actual.records.map(r => r.location.row), dataRows);
    assert.deepEqual(actual.records.map(r => r.location.line ?? r.location.row), physical);
    assert.equal(actual.records[0].location.fields.tax.column, 3);
    if (table === 2) assert.deepEqual(actual.records[1].location.fields.net, {sheet: '正常合成原票', row: 9, column: 8, cell: 'H9', header: '不含税金额'});
    const forged = structuredClone(actual);
    forged.records[0].data.tax = '0.01';
    assert.deepEqual(replayReports(scope, [forged]).records, actual.records);
  }
});

test('既有表头映射与坐标在同一原件的逐票业务摘要、原记录和位置一致', async () => {
  for (const input of [source(csv([blue, red])), source(await workbook(), '.xlsx')]) {
    const xlsx = input.extension === '.xlsx', readPlan = planFor(input, xlsx ? 4 : 1, xlsx ? 2 : 1);
    const planned = report(input, readPlan);
    const {readPlan: _plan, ...legacy} = mapping(input, readPlan);
    legacy.columns = Object.fromEntries(Object.entries(columns).map(([field, col]) => [field, headers[col - 1]]));
    if (xlsx) Object.assign(legacy, {sheet: '正常合成原票', headerRow: 4});
    const testSource = {kind: xlsx ? 'invoice_xlsx' : 'invoice_csv', sourceId: 'sales', scope, text: input.bytes.toString(xlsx ? 'base64' : 'utf8'), fileSha256: input.sha256, mapping: legacy};
    const existing = preflightMaterials({scope, sources: [testSource]});
    assert.equal(existing.ok, true);
    assert.equal(planned.ok, true);
    for (const field of ['data', 'docId', 'semanticDigest', 'raw', 'fileSha256', 'duplicateStatus']) {
      assert.deepEqual(planned.records.map(r => r[field]), existing.records.map(r => r[field]));
    }
    assert.deepEqual(planned.records[0].location, existing.records[0].location);
    // 新计划的 CSV 行号还区分引号内单独 CR；旧读取器只在引号内遇到 LF 时递增。
    if (xlsx) assert.deepEqual(planned.records[1].location, existing.records[1].location);
    else assert.deepEqual([planned.records[1].location.line, existing.records[1].location.line], [4, 3]);
    assert.notEqual(planned.sources[0].sourceVersion, existing.sources[0].sourceVersion);
  }
});

test('互换主体或税额、用名称代替识别号、同一计划跨账套企业均拒绝', () => {
  const input = source(csv([blue])), readPlan = planFor(input);
  for (const [a, b] of [['sellerKey', 'buyerKey'], ['net', 'tax'], ['gross', 'net']]) {
    const swapped = structuredClone(readPlan);
    [swapped.columns[a], swapped.columns[b]] = [swapped.columns[b], swapped.columns[a]];
    rejected(input, swapped, 'source_read_plan_field_conflict', a === 'sellerKey' ? {role: 'purchase'} : {});
  }
  const wrongScope = {...scope, enterpriseKey: 'PRIVATE-OTHER-BOOK'};
  assert.deepEqual(rejected(input, readPlan, 'enterprise_mismatch', {}, wrongScope), {code: 'enterprise_mismatch', sourceIndex: 0, row: 1, line: 2});
  rejected(input, readPlan, 'enterprise_mismatch', {role: 'purchase'});
  assert.equal(report(input, readPlan, {role: 'purchase'}, {...scope, enterpriseKey: blue[0]}).ok, true);
  const names = [...headers]; names[0] = '购买方名称';
  const named = source(csv([blue], names));
  rejected(named, planFor(named), 'source_read_plan_field_conflict');
});

test('本机原文中至少一列能区分净额与税额、买方与卖方，两个不明代号转回显式表头核对', () => {
  for (const [first, second] of [['net', 'tax'], ['sellerKey', 'buyerKey']]) {
    for (const unknown of [first, second]) {
      const names = [...headers]; names[columns[unknown] - 1] = 'PRIVATE-导出字段甲';
      const input = source(csv([blue], names));
      assert.equal(report(input, planFor(input)).ok, true);
    }
    const names = [...headers]; names[columns[first] - 1] = 'PRIVATE-导出字段甲'; names[columns[second] - 1] = 'PRIVATE-导出字段乙';
    const input = source(csv([blue], names));
    rejected(input, planFor(input), 'source_read_plan_field_unproved');
  }
});

test('表头位置不能跳过在前的记录和资料块；外加原值、重复列、遗漏原票栏和冲突计划均拒绝', () => {
  const input = source(csv([blue])), valid = planFor(input);
  const withOld = source(csv([blue], headers, [headers, [...blue.slice(0, 4), 'PRIVATE-OTHER', ...blue.slice(5)]]));
  rejected(withOld, planFor(withOld, 4), 'source_read_plan_skipped_data');
  rejected(withOld, planFor(withOld, 3), 'source_read_plan_header_missing');
  assert.throws(() => inspectInvoiceSource(input, {readPlan: {...valid, overrides: {net: 'PRIVATE-INJECTED'}}}), {code: 'source_read_plan_invalid'});
  rejected(input, {...valid, columns: {...columns, net: columns.tax}}, 'source_read_plan_columns_invalid');
  const omitted = structuredClone(valid); delete omitted.columns.originalNumber;
  rejected(input, omitted, 'source_read_plan_field_conflict');
  rejected(input, valid, 'fields_invalid', {columns: {net: 'PRIVATE-INJECTED'}});
  rejected(input, {...valid, headerRow: 93}, 'source_read_plan_header_missing');
  const prior = ['未知栏甲', '未知栏乙', '未知栏丙', '未知栏丁', '未知栏戊'];
  for (const cover of [[prior, ['000193345', '2026-01-02', '8.20', '0.20', '8.40']], [headers, blue], [blue]]) {
    const withBlock = source(csv([blue], headers, cover));
    const headerLine = cover.length + 1 + (cover.includes(blue) ? 1 : 0);
    rejected(withBlock, planFor(withBlock, headerLine), 'source_read_plan_skipped_data');
  }
});

test('金额、日期、红字原票和原件摘要重验；拒绝修改后的字节和伪造转换数据', () => {
  for (const [row, field, value, code] of [
    [blue, 'tax', 'PRIVATE-NOT-A-TAX', 'amount_invalid'], [blue, 'gross', '1781.30', 'invoice_total_mismatch'],
    [blue, 'date', '2026-09-30', 'date_outside_scope'], [red, 'originalNumber', '', 'correction_reference_required'],
    [red, 'originalSourceVersion', '', 'correction_reference_required'], [red, 'originalNumber', red[1], 'correction_reference_invalid'],
    [blue, 'status', 'PRIVATE-STATUS', 'invoice_status_unsupported'],
  ]) {
    const changed = [...row]; changed[columns[field] - 1] = value;
    const input = source(csv([changed])); rejected(input, planFor(input), code);
  }
  const unsignedRed = [...red]; for (const key of ['net', 'tax', 'gross']) unsignedRed[columns[key] - 1] = blue[columns[key] - 1];
  const input = source(csv([unsignedRed])), readPlan = planFor(input);
  rejected(input, readPlan, 'red_sign_invalid');
  assert.equal(report(input, readPlan, {redSign: 'unsigned_positive'}).records[0].data.tax, '-51.88');
  const changed = source(Buffer.concat([input.bytes, Buffer.from('\r\n')]));
  rejected(changed, readPlan, 'source_read_plan_source_changed');
  rejected({...changed, sha256: input.sha256}, readPlan, 'source_digest_invalid');
  assert.throws(() => inspectInvoiceSource({...changed, sha256: input.sha256}), {code: 'source_read_plan_source_changed'});
});

test('坐标仍经原 XLSX 单元格类型、公式和金额格式校验', async () => {
  for (const [modify, code] of [
    [s => { s.getCell('B6').value = 19766901; }, 'xlsx_text_required'],
    [s => { s.getCell('H6').value = {formula: '100-1', result: 99}; }, 'xlsx_formula_unsupported'],
    [s => { s.getCell('C6').value = 51.88; s.getCell('C6').numFmt = '0.00%'; }, 'xlsx_numeric_format_unsupported'],
  ]) {
    const input = source(await workbook(modify), '.xlsx');
    rejected(input, planFor(input, 4, 2), code);
  }
});

test('接收库重启后从原始字节和同一坐标重建回执，原件变化或位置歧义不能追加', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'invoice-receipt-plan-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const input = source(await workbook(), '.xlsx'), origin = join(dir, 'PRIVATE-file.xlsx'), store = join(dir, 'store');
  const config = join(dir, 'invoice.json'), scopeFile = join(dir, 'scope.json'), readPlan = planFor(input, 4, 2);
  const storeRun = (command, id, configPath) => {
    const out = join(dir, id + '.json'), args = [command, '--store', store, ...(configPath ? ['--config', configPath] : []), '--output', out];
    return {out, child: cli('offline-material-store', args)};
  };
  writeFileSync(origin, input.bytes); writeJson(scopeFile, {scope});
  const description = {scope, sources: [{sourceId: 'sales', kind: 'invoice_xlsx', scope, path: origin, mapping: mapping(input, readPlan)}]};
  writeJson(config, description);
  assert.equal(storeRun('init', 'init', scopeFile).child.status, 0);
  const first = storeRun('receive', 'first', config); assert.equal(first.child.status, 0, first.child.stdout + first.child.stderr);
  noRaw(first.child.stdout);
  const receipt = json(first.out), next = storeRun('inspect', 'inspect'); assert.equal(next.child.status, 0);
  assert.deepEqual(json(next.out).reports, receipt.reports);
  const retry = storeRun('receive', 'retry', config); assert.equal(retry.child.status, 0);
  assert.deepEqual(json(retry.out).receiptIds, receipt.receiptIds);
  const original = receipt.reports[0];
  assert.deepEqual(original.records.map(row => row.location.fields.net.cell), ['H6', 'H9']);
  assert.equal(digest(Buffer.from(original.sources[0].rawContent, 'base64')), digest(input.bytes));
  const stale = {...readPlan, sourceSha256: 'b'.repeat(64)};
  description.sources[0].mapping.readPlan = stale; writeJson(config, description);
  const failed = storeRun('receive', 'failed', config);
  assert.equal(failed.child.status, 4); noRaw(failed.child.stdout);
  assert.equal(json(failed.out).code, 'material_rejected');
  const checked = storeRun('inspect', 'check'); assert.equal(checked.child.status, 0);
  assert.deepEqual(json(checked.out).receipts, receipt.receipts);
  assert.deepEqual(json(checked.out).reports, receipt.reports);
});

function namedReport(input, labels, sheet, headerRow) {
  const mapping = {...settings, format: 'invoice-summary-' + input.extension.slice(1) + '-v1',
    columns: Object.fromEntries(Object.entries(columns).map(([key,col]) => [key, labels[col-1]])),
    ...(sheet && {sheet, headerRow})};
  return preflightMaterials({scope, sources:[{scope, sourceId:'sales', kind:'invoice_' + input.extension.slice(1), mapping,
    text:input.bytes.toString(input.extension === '.xlsx' ? 'base64' : 'utf8'), fileSha256:input.sha256}]});
}

test('离线发票按原标签和按坐标核对金额列、逐行币种及相反经济含义', () => {
  const unitCode='source_read_plan_unit_unsupported';
  for(const [field,label,value,code] of [
    ['net','不含税金额（万元）',blue[7],unitCode],['tax','税额（分）',blue[2],unitCode],
    ['tax','税率（%）',blue[2],'source_read_plan_field_conflict'],['date','付款日期',blue[3],'source_read_plan_field_conflict'],
    ['buyerKey','供应商统一社会信用代码',blue[0],'source_read_plan_field_conflict'],
    ['gross','价税合计（人民币元）',blue[5],null],
    [null,'币种','USD',unitCode],[null,'金额单位','分',unitCode],[null,'币种','人民币',null],
    [null,'单位','升',null],[null,'数量单位','件',null],[null,'所属期','2026-09','date_outside_scope'],
  ]) {
    const labels=[...headers], row=[...blue], pos=field ? columns[field]-1 : labels.length;
    labels[pos]=label;row[pos]=value;
    const input=source(csv([row],labels));
    for(const result of [report(input,planFor(input)),namedReport(input,labels)]) {
      if (code) {
        assert.equal(result.errors[0]?.code,code,label);
        assert.deepEqual(result.records,[]);
        assert.equal(result.authorizesExecution,false);
      } else {
        assert.equal(result.ok,true,label);assert.equal(result.records[0].data.gross,'1781.29');
      }
    }
  }
});

test('其他可见工作表、合并封面及打印页眉的声明覆盖坐标选择，保留正确元口径和无关公式',async()=>{
  const unitCode='source_read_plan_unit_unsupported';
  for(const [label,build,code] of [
    ['合并单位',(cover)=>{cover.mergeCells('A1:F1');cover.getCell('A1').value='销售清单（全表金额单位：万元）';},unitCode],
    ['合并元',(cover)=>{cover.mergeCells('A1:F1');cover.getCell('A1').value='销售清单（金额单位：人民币元）';},null],
    ['主体',(cover)=>{cover.mergeCells('B1:F1');cover.getCell('A1').value='本方税号';cover.getCell('B1').value='PRIVATE-OTHER';},'enterprise_mismatch'],
    ['范围',(cover)=>{cover.addRow(['统计期间','2026-09']);},'date_outside_scope'],
    ['原件外的公式',(cover)=>{cover.addRow(['金额单位','万元']);cover.addRow([{formula:'4+5',result:9}]);},unitCode],
    ['缓存的货币',(cover)=>{cover.addRow(['币种',{formula:'"CNY"',result:'CNY'}]);},'xlsx_formula_unsupported'],
    ['逐行外币',(cover)=>{cover.addRows([['发票号码','不含税金额','币别'],['0004','2.00','EUR']]);},unitCode],
    ['其他票面公式',(cover)=>{cover.addRows([['发票号码','不含税金额','币别'],['0004',{formula:'1+1',result:2},'CNY']]);},'xlsx_formula_unsupported'],
    ['打印页眉',(cover)=>{cover.headerFooter.oddHeader='&C全册金额单位：万元';},unitCode],
    ['未启用的偶数页',(cover)=>{cover.headerFooter.evenHeader='&C全册金额单位：万元';},null],
    ['货物单位',(cover)=>{cover.addRows([['商品数量单位','升'],['制表人','合成制表人']]);},null],
  ]){
    const book=new ExcelJS.Workbook(), cover=book.addWorksheet('Sheet1'), sheet=book.addWorksheet('发票清单');
    build(cover);sheet.addRows([headers,blue]);const input=source(Buffer.from(await book.xlsx.writeBuffer()),'.xlsx');
    for (const r of [report(input,planFor(input,1,2)),namedReport(input,headers,sheet.name,1)]) {
      if(code){assert.equal(r.errors[0]?.code,code,label);assert.deepEqual(r.records,[]);}
      else{assert.equal(r.ok,true,label);assert.equal(r.records[0].data.net,'1729.41');}
    }
  }
});

test('独立票表的本页声明只管本组票，同张票的附件与全册声明继续约束所选发票',async()=>{
  for (const [scenario,owner,code,caption,accepted] of [
    ['另一销方','OTHER-ISSUER','0240','本页金额单位：万元',true],
    ['同号异码',scope.enterpriseKey,'0922','本页金额单位：万元',true],
    ['同票',scope.enterpriseKey,'0240','本页金额单位：万元',false],
    ['附表未印代码',scope.enterpriseKey,'','本页金额单位：万元',false],
    ['另一销方印明全册','OTHER-ISSUER','0240','本工作簿金额单位：万元',false],
  ]) {
    const book = new ExcelJS.Workbook(), sale = book.addWorksheet('本页一'), attachment = book.addWorksheet('本页二');
    sale.addRows([headers,blue]);
    const other = [...blue];
    other[columns.sellerKey-1] = owner; other[columns.code-1] = code;
    attachment.addRows([[caption],headers,other]);
    const input = source(Buffer.from(await book.xlsx.writeBuffer()),'.xlsx');
    for (const result of [report(input,planFor(input)),namedReport(input,headers,sale.name,1)]) {
      assert.equal(result.ok,accepted,scenario);
      if (accepted) assert.deepEqual(result.records.map(r=>r.data.gross),['1781.29']);
      else assert.equal(result.errors[0].code,'source_read_plan_unit_unsupported');
    }
  }
});
