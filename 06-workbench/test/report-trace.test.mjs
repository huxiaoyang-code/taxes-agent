
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openTraceBrowser } from './helpers/report-trace-browser.mjs';
import { McpStdioClient } from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';

const root = mkdtempSync(join(tmpdir(), 'report-trace-test-'));
const originals = join(root, 'originals'), data = join(root, 'book');
process.env.WORKBENCH_DATA_DIR = data;
process.env.FINANCE_DATABASE_PATH = join(data, 'workbench.db');
process.env.FINANCE_SOURCE_ROOT = originals;
process.env.FINANCE_AUDIT_DIR = join(root, 'audit');
const { db } = await import('../server/db.mjs');
const accounting = await import('../server/accounting.mjs');
const { readTraceCell } = await import('../server/report-trace-query.mjs');
const { buildQuarterReview } = await import('../server/quarter-review.mjs');
const { resolveDirectFinanceTarget } = await import('../server/direct-finance-target.mjs');
const { assertSupportedDatabaseConnection, createBackup, verifyBackup, SNAPSHOT_FILE } = await import('../server/local-backup.mjs');
const { syntheticVoucherEvidence } = await import('./helpers/synthetic-posting-evidence.mjs');
const month = '2026-01';
const workbench = fileURLToPath(new URL('../server/server.mjs', import.meta.url));
const mcpServer = fileURLToPath(new URL('../../05-reconstruction/codex/mcp/finance-mcp/server.mjs', import.meta.url));
const set = (key, start_period = month) => accounting.createAccountSet({ name: key, start_period, enterprise: { enterpriseKey: key } }).id;
const scope = (id, token) => ({ accountSetId: id, ...token });

function file(key, name, content) {
  const dir = join(originals, key);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}
const ref = (path, jsonPointer) => ({ path, jsonPointer });
const identity = (inputPointer, path, pointer, corroboratingSources) => ({
  inputPointer, parameterLabel: inputPointer, transform: 'identity',
  sources: [ref(path, pointer)], ...(corroboratingSources ? { corroboratingSources } : {}),
});

function property(key, areas, reason) {
  const amount = areas[0] === 60 ? 720 : 700;
  const document = file(key, '结算单.json', { date: '2026-01-20', gross: 1200, purpose: '物业管理' });
  const areaFile = file(key, '面积.csv', '部门,面积\n管理部,' + areas[0] + '\n销售部,' + areas[1] + '\n');
  const support = file(key, '付款回单.json', { amount: 1200, date: '2026-01-20' });
  const extra = file(key, '物业合同.json', { amount: 1200, purpose: '物业管理' });
  const sourceRefs = [ref(document, '/gross'), { path: areaFile, row: 2, column: 2 }, { path: areaFile, row: 3, column: 2 }];
  const ratio = i => ({
    inputPointer: '/entries/' + i + '/debit', parameterLabel: '分摊金额', transform: 'proportional-allocation',
    reason: '按确认的使用面积分摊', allocation: { part: i + 1, remainderPart: 2 },
    sources: sourceRefs, ...(i === 0 ? { corroboratingSources: [ref(extra, '/amount'), ref(support, '/amount')] } : {}),
  });
  const mappings = [identity('/voucher_date', document, '/date'), ratio(0), ratio(1), identity('/entries/2/credit', support, '/amount')];
  if (reason) mappings.push({ inputPointer: '/entries/0/code', parameterLabel: '管理科目', transform: 'selection',
    reason: '物业使用部门是管理部', sources: [ref(document, '/purpose')] });
  return {
    document, areaFile, support, input: {
      period: month, voucher_date: month + '-20', number: 12, summary: '手工摘要，未留理由',
      entries: [{ code: '5602', debit: amount }, { code: '5601', debit: 1200 - amount }, { code: '1002', credit: 1200 }],
      businessEvidence: { businessLabel: '物业费', method: '按使用面积分摊', mappings,
        cashFlowAllocations: [{ item: '支付其他与经营活动有关的现金', amount: 1200, sources: [ref(support, '/amount')], reason: '经营用房物业费' }] },
    },
  };
}
const journal = (id, key, { from, to, amount, period = month, number, red = false, status = 'posted' }) =>
  accounting.createVoucher(id, syntheticVoucherEvidence({ period, number, status,
    entries: [{ code: to, debit: red ? -amount : amount }, { code: from, credit: red ? -amount : amount }],
  }, join(originals, key)));

let child, port, mcp, exited;
before(async () => {
  child = spawn(process.execPath, [workbench], { env: { ...process.env, PORT: '0', HOST: '127.0.0.1', NODE_NO_WARNINGS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  exited = new Promise(resolve => child.once('exit', resolve));
  port = await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', chunk => {
      out += chunk;
      const match = /127\.0\.0\.1:(\d+)/.exec(out);
      if (match) resolve(Number(match[1]));
    });
    child.stderr.on('data', chunk => { out += chunk; });
    child.once('exit', code => reject(new Error('工作台退出 ' + code + ' ' + out)));
    child.once('error', reject);
  });
  mcp = new McpStdioClient(mcpServer, { cwd: root, env: { ...process.env,
    FINANCE_MCP_PROFILE: 'direct', FINANCE_QUERY_DISCOVERY: 'canonical',
    FINANCE_API_BASE: 'http://127.0.0.1:' + port, FINANCE_BUSINESS_SESSION: '', FINANCE_REQUIRE_BOUND_READS: '0',
  } }).start();
  await mcp.initialize('report-trace-test');
});
after(async () => {
  await mcp?.close();
  if (child && child.exitCode === null) { child.kill(); await exited; }
  db.close();
  rmSync(root, { recursive: true, force: true });
});

async function http(id, suffix, params = {}) {
  const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined));
  return fetch('http://127.0.0.1:' + port + '/api/account-sets/' + id + '/' + suffix + '?' + query,
    { signal: AbortSignal.timeout(20000) });
}
async function ok(response) {
  const res = await response;
  const result = await res.json();
  assert.equal(res.status, 200, JSON.stringify(result));
  return result;
}
const exportReport = (id, kind, period = month) => ok(http(id, 'reports/' + kind + '/export-data', { period }));
const cell = (id, args) => ok(http(id, 'report-trace/cell', { period: month, kind: 'income-statement', row: 'administrative-expense', column: 'current', ...args }));
async function tool(args) {
  const result = await mcp.call('finance_report_trace', args);
  assert.equal(result.isError, false, result.text);
  return result.data;
}
const field = (id, args) => tool(scope(id, { action: 'voucher_field', lineNo: 1, field: 'amount', ...args }));
const totals = (result, reportAmount, sum, difference) =>
  assert.deepEqual([result.reportAmount, result.sum, result.difference], [reportAmount, sum, difference]);
const coordinates = result => result.sources.map(s => s.location);
const entryIds = voucherId => db.prepare('SELECT id FROM voucher_entries WHERE voucher_id=? ORDER BY line_no').all(voucherId).map(row => row.id);
const state = id => JSON.stringify(db.prepare('SELECT v.id,v.status,e.id,e.debit,e.credit FROM vouchers v JOIN voucher_entries e ON e.voucher_id=v.id WHERE v.account_set_id=? ORDER BY v.id,e.id').all(id));

test('工作台冷启动的增量 CSV 凭证导入通过正式 MCP 并保留真实行列', async () => {
  const key = 'TRACE-CSV-COLD';
  const path = file(key, '增量凭证.csv',
    '期间,日期,凭证字,凭证号,摘要,科目编码,借方,贷方\n2026-01,2026-01-28,记,9,合成收款,1002,100.25,0\n2026-01,2026-01-28,记,9,合成收入,5001,0,100.25\n');
  const imported = await mcp.call('book_import_incremental', {
    mode: 'create', dryRun: false, batchId: 'trace-csv-cold', source: { system: 'trace-test', enterpriseKey: key },
    meta: { name: key, accounting_standard: '小企业会计准则', start_period: month }, paths: { vouchers: path },
  });
  assert.equal(imported.isError, false, imported.text);
  const result = db.prepare(`SELECT v.id,v.account_set_id FROM vouchers v JOIN import_enterprise_account_sets a
    ON a.account_set_id=v.account_set_id WHERE a.enterprise_key=? AND v.number=9`).get(key);
  assert.ok(result, imported.text);
  const version = (await exportReport(result.account_set_id, 'income-statement')).traceVersion;
  const entry = await field(result.account_set_id, { voucherId: result.id, lineNo: 2, field: 'credit', version, depth: 'recalculate' });
  assert.deepEqual([entry.value, entry.calculation.result, entry.calculation.difference], ['100.25','100.25','0.00']);
  assert.equal(entry.status, 'reviewable');
  assert.deepEqual(entry.sources[0].location, { row: 3, column: 8 });
});

test('AC-01/02/05/06/07/08/09 工作台、真实 MCP、原件版本、分页与账套隔离', async () => {
  const id = set('TRACE-ONE'), other = set('TRACE-TWO');
  const initial = property('TRACE-ONE', [60, 40], true);
  const draft = accounting.createVoucher(id, initial.input);
  assert.equal(draft.status, 'draft');
  const posted = accounting.postVoucher(id, draft.id);
  assert.equal(accounting.postVoucher(id, draft.id).id, posted.id);
  assert.equal(posted.status, 'posted');

  const first = await exportReport(id, 'income-statement');
  const v1 = first.traceVersion;
  const data = await cell(id, { version: v1, limit: 1 });
  totals(data, '720.00', '720.00', '0.00');
  assert.equal(data.totalCount, 1);
  assert.deepEqual([data.items[0].voucher.word, data.items[0].voucher.number, data.items[0].lineNo, data.items[0].amount], ['记', 12, 1, '720.00']);
  assert.ok(coordinates(data.items[0]).includes('/gross'));
  assert.ok(coordinates(data.items[0]).includes('第2行，第2列'));
  assert.ok(coordinates(data.items[0]).includes('第3行，第2列'));
  assert.equal(data.items[0].sources.length, 5);
  const index = data.items[0].sources.find(source => source.location === '/gross');
  const original = await ok(http(id, 'report-trace/original', { version: v1, originalId: index.originalId }));
  assert.equal(original.vouchers[0].voucherId, posted.id);
  const originalBytes = await http(id, 'report-trace/original', { version: v1, originalId: index.originalId, open: 1 });
  assert.deepEqual(await originalBytes.json(), { date: '2026-01-20', gross: 1200, purpose: '物业管理' });
  const detail = await ok(http(id, 'report-trace/voucher', { voucherId: posted.id, version: v1 }));
  assert.equal(detail.entries[0].amount.allocation.original, '1200.00');

  if (process.env.REPORT_TRACE_BROWSER) {
    const browser = await openTraceBrowser(process.env.REPORT_TRACE_BROWSER, join(root, 'browser'), 'http://127.0.0.1:' + port + '/');
    try {
      const observed = await browser.evaluate(`(async () => {
        const pause=()=>new Promise(resolve=>setTimeout(resolve,40));
        async function wait(selector){
          for(let i=0;i<100;i++){const node=document.querySelector(selector);if(node)return node;await pause();}
          throw Error('未显示 '+selector);
        }
        await wait('#accountSetSelect option[value="${id}"]');
        await loadSets(${id});
        await wait('#voucherList table');
        const grid=await traceApi(${id},'grid',{version:'${v1}'});
        document.querySelector('#tab-reports').classList.add('active');
        renderTraceGrid(${id},grid,'income-statement');
        (await wait('[aria-label="管理费用 本期发生 720.00"]')).click();
        const summary=await wait('dialog[open] .trace-summary');
        const values=[...summary.querySelectorAll('dd')].slice(3,7).map(node=>node.textContent);
        await wait('dialog[open] [data-trace-source]');
        const button=[...document.querySelectorAll('dialog[open] [data-trace-source]')].find(node=>node.textContent.includes('/gross'));
        button.click();
        for(let i=0;i<100&&document.querySelectorAll('dialog[open]').length<2;i++)await pause();
        const original=[...document.querySelectorAll('dialog[open]')].at(-1);
        return {values,location:original.textContent,link:original.querySelector('a')?.href};
      })()`);
      assert.deepEqual(observed.values, ['720.00','720.00','0.00','相符']);
      assert.match(observed.location, /原件位置 \/gross/);
      assert.match(observed.location, /记-12/);
      assert.ok(observed.link.includes(index.originalId));
    } finally { await browser.close(); }
  }
  const saved = state(id);
  assert.deepEqual(await cell(id, { version: v1, limit: 1 }), data);
  assert.equal((await cell(id, { version: v1, offset: 1 })).sum, '720.00');
  assert.equal(state(id), saved);
  const plain = await field(id, { voucherId: posted.id });
  assert.equal(plain.status, 'reviewable');
  assert.equal(plain.value, '720.00');
  assert.equal(plain.sources[0].location, '/gross');
  const why = await field(id, { voucherId: posted.id, version: v1, depth: 'recalculate' });
  assert.deepEqual(why.calculation.basis, ['60', '40']);
  assert.deepEqual(why.calculation.amounts, ['720.00', '480.00']);
  assert.equal(why.calculation.allocated, '1200.00');
  assert.equal(why.calculation.difference, '0.00');
  assert.equal((await field(id, { voucherId: posted.id, field: 'account_code', depth: 'explain' })).recordedReason, true);
  assert.equal((await field(id, { voucherId: posted.id, field: 'summary', depth: 'explain' })).reason, null);

  accounting.unpostVoucher(id, posted.id);
  accounting.deleteVoucher(id, posted.id);
  const next = property('TRACE-ONE', [70, 50], false);
  const replaced = accounting.createVoucher(id, { ...next.input, status: 'posted' });
  const v2 = (await exportReport(id, 'income-statement')).traceVersion;
  assert.notEqual(v1, v2);
  const current = await cell(id, {});
  totals(current, '700.00', '700.00', '0.00');
  assert.equal(current.version, v2);
  const updated = await field(id, { voucherId: replaced.id, version: v2, depth: 'recalculate' });
  assert.deepEqual(updated.calculation.basis, ['70', '50']);
  assert.deepEqual(updated.calculation.amounts, ['700.00', '500.00']);
  const missingReason = await field(id, { voucherId: replaced.id, field: 'account_code', depth: 'explain' });
  assert.equal(missingReason.value, '5602');
  assert.equal(missingReason.reason, null);
  assert.ok(missingReason.gaps.includes('historical_reason_missing'));

  writeFileSync(next.document, JSON.stringify({ date: '2026-01-21', gross: 1200, purpose: '物业管理' }));
  const afterSwap = await cell(id, { version: v1 });
  totals(afterSwap, '720.00', '720.00', '0.00');
  assert.equal(afterSwap.evidenceStatus, 'original_unavailable');
  assert.equal((await http(id, 'report-trace/original', { version: v1, originalId: index.originalId, open: 1 })).status, 410);
  const replay = await field(id, { voucherId: posted.id, version: v1, depth: 'recalculate' });
  assert.deepEqual(replay.calculation.basis, ['60', '40']);
  assert.equal(replay.calculation.difference, '0.00');
  const subdir = join(originals, 'TRACE-ONE');
  renameSync(subdir, subdir + '-offline');
  try {
    const offline = await cell(id, { version: v2 });
    totals(offline, '700.00', '700.00', '0.00');
    assert.equal(offline.evidenceStatus, 'original_unavailable');
    const publishedWithPendingEvidence = await exportReport(id, 'income-statement');
    const latest = await cell(id, { version: publishedWithPendingEvidence.traceVersion });
    totals(latest, '700.00', '700.00', '0.00');
    assert.equal(latest.evidenceStatus, 'original_unavailable');
  } finally { renameSync(subdir + '-offline', subdir); }

  const otherInput = property('TRACE-TWO', [70, 50], true);
  const otherVoucher = accounting.createVoucher(other, { ...otherInput.input, status: 'posted' });
  assert.equal((await field(other, { word: '记', number: 12, voucherPeriod: month })).voucher.voucherId, otherVoucher.id);
  assert.equal((await http(other, 'report-trace/original', { originalId: index.originalId })).status, 404);
  assert.equal((await http(other, 'report-trace/grid', { version: v1 })).status, 404);
  assert.equal((await mcp.call('finance_report_trace', scope(other, { action: 'voucher_field', voucherId: posted.id,
    lineNo: 1, field: 'amount', version: v1 }))).isError, true);
  assert.equal((await http(id, 'report-trace/cell', { version: v2, depth: 'recalculate' })).status, 400);
  assert.equal((await fetch('http://127.0.0.1:' + port + '/agent/tools/finance_report_trace', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'cell', depth: 'recalculate', accountSetId: id }) })).ok, false);
  assertSupportedDatabaseConnection(db);
  const backup = createBackup({ dbPath: process.env.FINANCE_DATABASE_PATH, outDir: join(root, 'trace-backup') });
  assert.equal(backup.ok, true, JSON.stringify(backup));
  assert.ok(backup.manifest.components.some(component => component.name === 'report-trace'));
  assert.equal(verifyBackup({ backupDir: backup.backupDir }).ok, true);
  const copy = new DatabaseSync(join(backup.backupDir, SNAPSHOT_FILE), { readOnly: true });
  try {
    const old = readTraceCell(copy, id, { version: v1, kind: 'income-statement', row: 'administrative-expense', column: 'current' });
    totals(old, '720.00', '720.00', '0.00');
    assert.equal(old.items[0].sources[0].location, '/gross');
  } finally { copy.close(); }
});

test('AC-03/04 跨期和期初来源、带符号零额、未知值、一分差额', async () => {
  const key = 'TRACE-BALANCE', id = set(key);
  const opening = file(key, '建账交接.json', { rows: [{ account: '1002', debit: 1000 }, { account: '3001', credit: 1000 }] });
  const evidence = (index, side) => ({ businessLabel: '建账交接', method: '采用交接表科目行',
    mappings: [identity('/' + side, opening, '/rows/' + index + '/' + side), identity('/code', opening, '/rows/' + index + '/account')] });
  accounting.setOpeningBalances(id, [{ code: '1002', debit: 1000, businessEvidence: evidence(0, 'debit') },
    { code: '3001', credit: 1000, businessEvidence: evidence(1, 'credit') }]);
  const receive = journal(id, key, { from: '5001', to: '1002', amount: 123.45 });
  const pay = journal(id, key, { from: '1002', to: '5602', amount: 23.45 });
  const b = await exportReport(id, 'balance-sheet');
  const selector = { period: month, version: b.traceVersion, kind: 'balance-sheet', row: 'cash' };
  const close = await cell(id, { ...selector, column: 'closing' });
  totals(close, '1100.00', '1100.00', '0.00');
  assert.equal(close.items[0].sources[0].location, '/rows/0/debit');
  assert.deepEqual(close.items.slice(1).map(x => [x.voucher.voucherId, x.lineNo, x.amount]), [[receive.id, 1, '123.45'], [pay.id, 2, '-23.45']]);
  const openingCell = await cell(id, { ...selector, column: 'opening' });
  totals(openingCell, '1000.00', '1000.00', '0.00');
  assert.equal(openingCell.totalCount, 1);
  accounting.ensurePeriod(id, '2026-02');
  const feb = await exportReport(id, 'balance-sheet', '2026-02');
  const prior = await cell(id, { ...selector, period: '2026-02', version: feb.traceVersion, column: 'opening' });
  totals(prior, '1100.00', '1100.00', '0.00');
  assert.equal(prior.items[2].voucher.period, month);

  const zeroKey = 'TRACE-ZERO', zeroId = set(zeroKey);
  const pos = journal(zeroId, zeroKey, { from: '1002', to: '5602', amount: 720 });
  const neg = journal(zeroId, zeroKey, { from: '1002', to: '5602', amount: 720, red: true });
  const zero = (await exportReport(zeroId, 'income-statement')).traceVersion;
  const net = await cell(zeroId, { version: zero, limit: 1 });
  totals(net, '0.00', '0.00', '0.00');
  assert.deepEqual([net.items[0].voucher.voucherId, net.items[0].amount], [pos.id, '720.00']);
  const second = await cell(zeroId, { version: zero, offset: net.nextOffset, limit: 1 });
  assert.deepEqual([second.items[0].voucher.voucherId, second.items[0].amount], [neg.id, '-720.00']);

  db.exec(`CREATE TRIGGER synthetic_report_trace_one_cent AFTER INSERT ON report_trace_entries
    WHEN NEW.voucher_id=${pos.id} AND NEW.line_no=1 BEGIN
      UPDATE report_trace_entries SET debit=NEW.debit-1 WHERE snapshot_id=NEW.snapshot_id AND entry_id=NEW.entry_id;
    END`);
  try {
    const report = await exportReport(zeroId, 'income-statement');
    totals(await cell(zeroId, { version: report.traceVersion }), '0.00', '-0.01', '-0.01');
  } finally { db.exec('DROP TRIGGER synthetic_report_trace_one_cent'); }

  db.exec(`CREATE TRIGGER synthetic_report_trace_unknown AFTER INSERT ON report_trace_entries
    WHEN NEW.voucher_id=${pos.id} AND NEW.line_no=1 BEGIN
      UPDATE report_trace_entries SET debit=NULL WHERE snapshot_id=NEW.snapshot_id AND entry_id=NEW.entry_id;
    END`);
  try {
    const report = await exportReport(zeroId, 'income-statement');
    const absent = await cell(zeroId, { version: report.traceVersion });
    totals(absent, '0.00', null, null);
    assert.equal(absent.amountStatus, 'not_calculable');
    assert.equal(absent.items[0].amount, null);
  } finally { db.exec('DROP TRIGGER synthetic_report_trace_unknown'); }
});

test('AC-10 月报与小企业季度包逐格金额、分录合计及日期窗口', async () => {
  const key = 'TRACE-FORMS', id = set(key);
  const third = '2026-03', first = month, second = '2026-02';
  accounting.ensurePeriod(id, second);
  accounting.ensurePeriod(id, third);
  accounting.setOpeningBalances(id, [{ code: '1002', debit: 2000 }, { code: '3001', credit: 2000 }]);
  const propertyVoucher = accounting.createVoucher(id, { ...property(key, [60, 40], true).input, status: 'posted' });
  const sales = journal(id, key, { from: '5001', to: '1002', amount: 425.19, period: second });
  const expense = journal(id, key, { from: '1002', to: '5602', amount: 25.19, period: third });
  const q = await buildQuarterReview({ target: scope(id, { period: third }), outputDir: join(root, 'quarter') });
  const quarterly = await ok(http(id, 'report-trace/grid', { version: q.traceVersion }));
  const monthly = [];
  for (const kind of ['balance-sheet', 'income-statement', 'cash-flow-statement']) {
    const report = await exportReport(id, kind, third);
    const grid = await ok(http(id, 'report-trace/grid', { version: report.traceVersion }));
    monthly.push(grid.sheets[0]);
  }
  const bsAmounts = ['2000.00','800.00','1225.19','1200.00'];
  const carry = ['0.00','-1200.00','-774.81','-800.00'];
  const quarterBs = {
    cash: bsAmounts, 'total-assets': bsAmounts,
    'paid-in-capital': Array(4).fill('2000.00'), 'unclosed-profit': carry, 'undistributed-profit': carry,
    'total-equity': bsAmounts, 'total-liabilities-and-equity': bsAmounts,
  };
  const pl = {
    'operating-revenue': ['0.00','425.19','0.00','425.19'],
    'administrative-expense': ['720.00','0.00','25.19','745.19'],
    'selling-expense': ['480.00','0.00','0.00','480.00'],
    'operating-profit': ['-1200.00','425.19','-25.19','-800.00'],
    'total-profit': ['-1200.00','425.19','-25.19','-800.00'],
    'net-profit': ['-1200.00','425.19','-25.19','-800.00'],
  };
  const quarterCf = {
    'line:6': ['1200.00','0.00','0.00','1200.00'], 'line:7': ['-1200.00','0.00','0.00','-1200.00'],
    'line:20': ['-1200.00','0.00','0.00','-1200.00'],
    'line:21': ['2000.00','800.00','1225.19','2000.00'],
    'line:22': ['800.00','1225.19','1200.00','1200.00'],
  };
  const monthlyCf = {
    'operating:5001': ['0.00','425.19'], 'operating:5602': ['-25.19','-25.19'],
    'subtotal:operating': ['-25.19','400.00'], net_increase: ['-25.19','400.00'],
    'cash:begin': ['1225.19','2000.00'], 'cash:end': ['1200.00','1200.00'],
    'cash:change': ['-25.19','-800.00'], 'indirect:净利润': ['-25.19','-800.00'],
    'indirect:经营活动产生的现金流量净额': ['-25.19','400.00'],
  };
  const counts = {};
  const maps = { 'balance-sheet': quarterBs, 'income-statement': pl, 'cash-flow-statement': quarterCf };
  for (const sheet of [...quarterly.sheets, ...monthly]) {
    const quarter = quarterly.sheets.includes(sheet);
    const version = quarter ? q.traceVersion : (await ok(http(id, 'report-trace/versions', { kind: sheet.kind, period: third })))[0].version;
    const expected = quarter ? maps[sheet.kind] : sheet.kind === 'cash-flow-statement' ? monthlyCf
      : Object.fromEntries(Object.entries(maps[sheet.kind]).map(([name, amounts]) => [name,
        sheet.kind === 'balance-sheet' ? [amounts[2], amounts[3]] : [amounts[2], amounts[3]]]));
    for (const row of sheet.rows) for (const [i, column] of sheet.columns.entries()) {
      const want = Object.hasOwn(expected,row.id) ? expected[row.id][i] : '0.00';
      const query = { version, kind: sheet.kind, row: row.id, period: third, column: column.key };
      const result = readTraceCell(db, id, query);
      assert.equal(row.cells[column.key], want, JSON.stringify(query));
      totals(result, want, want, '0.00');
      counts[(quarter ? 'quarter-' : 'month-') + sheet.kind] = (counts[(quarter ? 'quarter-' : 'month-') + sheet.kind] ?? 0) + 1;
    }
  }
  const net = await cell(id, { version: q.traceVersion, period: third, row: 'net-profit', column: 'quarter' });
  assert.deepEqual(net.items.map(x => x.voucher.voucherId).sort(), [propertyVoucher.id, propertyVoucher.id, sales.id, expense.id].sort());
  const classified = await cell(id, { version: q.traceVersion, period: third, kind: 'cash-flow-statement', row: 'line:6', column: first });
  assert.equal(classified.items[0].lineNo, 3);
  assert.equal(classified.items[0].sources[0].location, '/amount');
  assert.deepEqual([quarterly.sheets[1].columns[1].key, quarterly.sheets[1].columns[3].key], [second, 'quarter']);
  assert.ok(counts['quarter-cash-flow-statement'] === 88);
  console.log('逐格检查数量', counts);
});

test('派生凭证折旧尾差、损益结转和按字号跨月候选', async () => {
  const key = 'TRACE-DERIVED', id = set(key);
  const jan = journal(id, key, { from: '5001', to: '1002', amount: 320, number: 12 });
  const feb = journal(id, key, { from: '5001', to: '1002', amount: 20, period: '2026-02', number: 12 });
  const candidates = await field(id, { word: '记', number: 12 });
  assert.equal(candidates.status, 'ambiguous');
  assert.deepEqual(candidates.candidates.map(row => [row.voucherId, row.period]), [[jan.id, month], [feb.id, '2026-02']]);
  journal(id, key, { from: '1002', to: '1601', amount: 100.01, period: month });
  accounting.addAssetCard(id, {
    kind: 'fixed', name: '合成三期折旧资产', original_cost: 100.01, residual_rate: 0,
    useful_life_months: 3, start_period: month, acquired_period: month,
    asset_account: '1601', accum_account: '1602', expense_account: '5602', origin: 'purchase', ledger_status: 'booked',
  });
  const deprec = accounting.generateDepreciation(id, month).voucher;
  const replay = await field(id, { voucherId: deprec.id, depth: 'recalculate' });
  assert.equal(replay.value, '33.33');
  assert.equal(replay.calculation.original, '100.01');
  assert.equal(replay.calculation.result, '33.33');
  assert.equal(replay.calculation.remainder, '0.02');
  assert.equal(replay.calculation.remainderPart, 3);
  const checkSides = async (voucher, version) => {
    for (const entry of voucher.entries) {
      for (const side of ['debit', 'credit']) {
        const value = Number(entry[side]).toFixed(2), direction = entry.debit ? 'debit' : 'credit';
        const replayed = await field(id, { voucherId: voucher.id, version, lineNo: entry.line_no, field: side, depth: 'recalculate' });
        assert.deepEqual([replayed.value, replayed.calculation.originalResult, replayed.calculation.result, replayed.calculation.difference],
          [value, value, value, '0.00']);
        assert.equal(replayed.calculation.direction, direction);
        assert.equal(replayed.calculation.field, side);
        if (side !== direction) assert.equal(replayed.calculation.operands, undefined);
      }
    }
  };
  await checkSides(deprec);
  const turned = accounting.carryForwardProfit(id, month).voucher;
  const carried = await field(id, { voucherId: turned.id, lineNo: turned.entries.length, depth: 'recalculate' });
  assert.equal(carried.value, '286.67');
  assert.equal(carried.calculation.result, '286.67');
  assert.equal(carried.calculation.difference, '0.00');
  const after = (await exportReport(id, 'income-statement')).traceVersion;
  const profit = await cell(id, { version: after, row: '净利润', column: '本期发生' });
  totals(profit, '286.67', '286.67', '0.00');
  assert.ok(profit.items.every(item => item.voucher.voucherId !== turned.id));
  await checkSides(deprec, after);
  await checkSides(turned, after);
  journal(id, key, { from: '5001', to: '1002', amount: 11, period: '2026-12' });
  const december = accounting.carryForwardProfit(id, '2026-12', { yearEnd: true });
  assert.ok(december.yearEndVoucher);
  const yearVersion = (await exportReport(id, 'balance-sheet', '2026-12')).traceVersion;
  await checkSides(december.voucher, yearVersion);
  await checkSides(december.yearEndVoucher, yearVersion);
});

test('历史兼容、企业及个体表式走实际出表口径', async () => {
  for (const profile of [
    { id: 'enterprise-2019-general-basic-v1', standard: '企业会计准则', revenue: '6001', cashRow: 'cash' },
    { id: 'individual-bookkeeping-semantic-v1', standard: '个体工商户会计制度', revenue: '5001', cashRow: 'bank' },
    { id: 'legacy-small-coa-v1', standard: '小企业会计准则', revenue: '5001', cashRow: '货币资金', legacy: true },
  ]) {
    const key = 'TRACE-' + profile.id;
    const id = accounting.createAccountSet({ name: key, accounting_standard: profile.standard,
      start_period: month, enterprise: { enterpriseKey: key } }).id;
    if (profile.legacy) db.prepare('UPDATE account_sets SET accounting_profile_id=? WHERE id=?').run(profile.id,id);
    const source = journal(id, key, { from: profile.revenue, to: '1002', amount: 123.45 });
    for (const kind of ['balance-sheet', 'income-statement', 'cash-flow-statement']) {
      const report = await exportReport(id, kind);
      const grid = await ok(http(id, 'report-trace/grid', { version: report.traceVersion }));
      const sheet = grid.sheets[0];
      assert.equal(sheet.form.profileId, profile.id);
      for (const row of sheet.rows) for (const column of sheet.columns) {
        const query = { version: report.traceVersion, kind, row: row.id, period: month, column: column.key };
        const result = readTraceCell(db,id,query);
        assert.equal(result.difference, '0.00', JSON.stringify(query));
        for (const item of result.items) assert.equal(item.voucher.voucherId, source.id);
      }
      if (kind === 'balance-sheet') totals(await cell(id, { version: report.traceVersion, kind, row: profile.cashRow, column: 'closing' }),
        '123.45', '123.45', '0.00');
    }
  }
});

test('分页分别报告整格和当前范围，并能定位后页离线原件', async () => {
  const key = 'TRACE-PAGES', id = set(key);
  const post = (number, amount) => {
    const date = '2026-01-20';
    const path = file(key, number + '.json', { date, amount });
    const voucher = accounting.createVoucher(id, { period: month, voucher_date: date, status: 'posted', number,
      entries: [{ code: '5602', debit: amount }, { code: '1002', credit: amount }],
      businessEvidence: { businessLabel: '合成管理费', method: '按原件金额入账', mappings: [
        identity('/voucher_date', path, '/date'), identity('/entries/0/debit', path, '/amount'),
        identity('/entries/1/credit', path, '/amount'),
      ] } });
    return { path, voucher };
  };
  const first = post(41, 12.34), second = post(42, 43.21);
  const version = (await exportReport(id, 'income-statement')).traceVersion, beforeState = state(id);
  renameSync(second.path, second.path + '.offline');
  const selector = { version, limit: 1 };
  const page1 = await cell(id, selector);
  totals(page1, '55.55', '55.55', '0.00');
  assert.equal(page1.evidenceStatus, 'unreviewed');
  assert.equal(page1.pageEvidenceStatus, 'reviewable');
  assert.deepEqual(page1.evidenceCoverage, { recordedMissing: 0, recheckedOnPage: 1, unchecked: 1 });
  assert.equal(page1.items[0].voucher.voucherId, first.voucher.id);
  assert.equal(page1.nextOffset, 1);
  const checked = await cell(id, { ...selector, view: 'gaps' });
  assert.equal(checked.items.length, 0);
  const page2 = await tool({ action: 'cell', accountSetId: id, period: month, kind: 'income-statement',
    row: 'administrative-expense', column: 'current', ...selector, view: 'gaps', offset: checked.nextOffset });
  totals(page2, '55.55', '55.55', '0.00');
  assert.equal(page2.evidenceStatus, 'original_unavailable');
  assert.equal(page2.pageEvidenceStatus, 'original_unavailable');
  assert.equal(page2.items[0].voucher.voucherId, second.voucher.id);
  assert.equal(page2.items[0].amount, '43.21');
  assert.equal(page2.items[0].sources[0].location, '/amount');
  assert.equal(page2.items[0].sources[0].status, 'original_unavailable');
  assert.equal(page2.nextOffset, null);
  assert.equal(state(id), beforeState);

  if (process.env.REPORT_TRACE_BROWSER) {
    for (let i = 0; i < 24; i++) journal(id, key, { from: '1002', to: '5602', amount: 0.01, red: i % 2 === 0 });
    // 让已离线的原件对应最后一条分录，本页和整格金额仍合计 55.55。
    const off = post(90, 0.01);
    journal(id, key, { from: '1002', to: '5602', amount: 0.01, red: true });
    // 新报表前让第二条恢复，最后一页另一份原件失联。
    renameSync(second.path + '.offline', second.path);
    const browser = await openTraceBrowser(process.env.REPORT_TRACE_BROWSER, join(root, 'paging-browser'), 'http://127.0.0.1:' + port + '/');
    try {
      const observed = await browser.evaluate(`(async () => {
        const wait=async fn=>{for(let i=0;i<200;i++){const found=fn();if(found)return found;await new Promise(r=>setTimeout(r,30))}throw Error(document.body.innerText.slice(-450))};
        await wait(()=>document.querySelector('#accountSetSelect option[value="${id}"]'));
        await loadSets(${id});
        document.querySelector('#rKind').value='income-statement';
        document.querySelector('#rPeriod').value='2026-01';
        document.querySelector('#btnRunReport').click();
        const click=await wait(()=>document.querySelector('button[aria-label="管理费用 本期发生 55.55"]'));
        click.click();
        const value=selector=>document.querySelector('dialog[open] '+selector)?.textContent;
        await wait(()=>value('[data-trace-evidence]')==='尚未查完');
        return [value('[data-trace-evidence]'),value('[data-trace-page-evidence]'),value('[data-trace-coverage]')];
      })()`);
      assert.deepEqual(observed, ['尚未查完', '可复核', '整格共 28 条，本页检查 25 条，其余 3 条未在本页检查。']);
      renameSync(off.path, off.path + '.offline');
      const secondPage = await browser.evaluate(`(async () => {
        const find=selector=>document.querySelector('dialog[open] '+selector);
        const wait=async fn=>{for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,30))}throw Error(find('[data-trace-body]')?.innerText)};
        find('[data-trace-mode]').click(); await wait(()=>find('[data-trace-mode]').textContent.includes('全部'));
        find('[data-next]').click(); await wait(()=>find('[data-trace-evidence]').textContent==='原版原件当前不可复核');
        return [find('[data-trace-page-evidence]').textContent,find('[data-trace-items]').textContent,
          [...find('.trace-summary').querySelectorAll('dd')].slice(3,6).map(x=>x.textContent)];
      })()`);
      assert.equal(secondPage[0], '原版原件当前不可复核');
      assert.match(secondPage[1], /记-90/);
      assert.match(secondPage[1], /90\.json.*\/amount/);
      assert.deepEqual(secondPage[2], ['55.55', '55.55', '0.00']);
    } finally { await browser.close(); }
  }
});

test('字段和规则原文仅在工作台可读，MCP 提供实际用途、分摊事实及精确引用', async () => {
  const key = 'TRACE-PRIVATE-FIELD', id = set(key);
  const summary = '行政甲物业费', reason = '已确认行政办公用途，按面积入管理费用';
  const rule = { title: '合成内部财务规则甲', locator: '内部条文甲的第 2 项', reason: '当天已确认合同甲用于行政办公' };
  const { input } = property(key, [60, 40], true);
  const source = file(key, '用途说明.json', { use: '行政办公用房', [summary]: summary });
  input.entries[0].summary = summary;
  Object.assign(input.businessEvidence.mappings.at(-1), { reason, sources: [ref(source, '/use')] });
  input.businessEvidence.mappings.push(identity('/entries/0/summary', source, '/' + summary));
  input.businessEvidence.rules = [rule];
  const voucher = accounting.createVoucher(id, { ...input, status: 'posted' });
  const version = (await exportReport(id, 'income-statement')).traceVersion;
  const selector = { voucherId: voucher.id, lineNo: 1, version };
  const memo = await field(id, { ...selector, field: 'summary', depth: 'explain' });
  const choice = await field(id, { ...selector, field: 'account_code', depth: 'explain' });
  assert.equal(memo.value, null);
  assert.equal(memo.calculation.originalResult, null);
  assert.equal(memo.sources[0].location, null);
  assert.ok(memo.sources[0].positionId);
  assert.equal(choice.recordedBasis.adoptedValue, '5602');
  assert.deepEqual(choice.recordedBasis.facts.map(fact => [fact.fact, fact.value, fact.source.location]),
    [['recorded_use', '行政办公用房', '/use']]);
  const allocation = choice.recordedBasis.relatedAllocation.calculation;
  assert.deepEqual([allocation.original, allocation.basis, allocation.amounts, allocation.result],
    ['1200.00', ['60', '40'], ['720.00', '480.00'], '720.00']);
  assert.equal(choice.reasonStatus, 'local_review');
  assert.match(choice.reason, /行政办公用房/);
  assert.equal(choice.rules[0].reference, choice.localReview + '#trace-rule-1');
  for (const secret of [summary, reason, rule.title, rule.locator, rule.reason, source]) {
    assert.ok(!JSON.stringify([memo, choice]).includes(secret));
  }
  const memoLink = new URL(memo.localReview, 'http://127.0.0.1:' + port);
  assert.deepEqual(Object.fromEntries(memoLink.searchParams), { trace: 'field', set: String(id),
    voucher: String(voucher.id), line: '1', entry: String(entryIds(voucher.id)[0]), field: 'summary', version });
  const endpoint = { ...selector, entryId: entryIds(voucher.id)[0] };
  const local = await ok(http(id, 'report-trace/field', { ...endpoint, field: 'summary' }));
  assert.equal(local.value, summary);
  assert.equal(local.sources[0].location, '/' + summary);
  const detail = await ok(http(id, 'report-trace/field', { ...endpoint, field: 'account_code' }));
  assert.equal(detail.reason, reason);
  assert.deepEqual(detail.rules.map(({ title, locator, reason }) => ({ title, locator, reason })), [rule]);
  assert.equal((await http(id, 'report-trace/field', { ...endpoint, field: 'account_code', depth: 'recalculate' })).status, 400);
  assert.equal((await http(id, 'report-trace/field', { ...endpoint, entryId: entryIds(voucher.id)[1], field: 'summary' })).status, 404);
  assert.equal((await http(set('TRACE-PRIVATE-OTHER'), 'report-trace/field', { ...endpoint, field: 'summary' })).status, 404);
  const external = await fetch('http://127.0.0.1:' + port + '/api/account-sets/' + id + '/report-trace/field?'
    + new URLSearchParams({ ...endpoint, field: 'summary' }), { headers: { origin: 'https://example.invalid' } });
  assert.equal(external.status, 403);

  if (process.env.REPORT_TRACE_BROWSER) {
    const browser = await openTraceBrowser(process.env.REPORT_TRACE_BROWSER, join(root, 'field-browser'),
      new URL(choice.rules[0].reference, memoLink).href);
    try {
      const observed = await browser.evaluate(`(async () => {
        for(let i=0;i<200;i++){
          const dialog=document.querySelector('dialog[open]');
          if(dialog?.querySelector('[data-trace-field-value]'))return [dialog.querySelector('[data-trace-field-value]').textContent,
            dialog.querySelector('#trace-recorded-reason').textContent,dialog.querySelector('#trace-rule-1').textContent];
          await new Promise(r=>setTimeout(r,30));
        }
        throw Error(document.body.innerText.slice(-350));
      })()`);
      assert.deepEqual(observed, ['5602', reason, [rule.title, rule.locator, rule.reason].join(' · ')]);
    } finally { await browser.close(); }
  }
});

test('MCP 旧账路径导入自动保存交接行和凭证字段，文本输入仍缺原件', async () => {
  const key = 'TRACE-CSV-PATH';
  const openings = '科目编码,借方,贷方\n1002,"2,345.67",0\n3001,0,"2,345.67"\n';
  const vouchers = '期间,日期,凭证字,凭证号,摘要,科目编码,借方,贷方\n\n2026-01,2026-01-15,记,12,合成旧账收款,1002,123.45,0\n2026-01,2026-01-15,记,12,合成旧账收入,5001,0,123.45\n';
  const path = file(key, 'openings.csv', openings), voucherPath = file(key, 'vouchers.csv', vouchers);
  async function importBook(enterpriseKey, args, name = 'legacy_book_import') {
    const response = await mcp.call(name, { dryRun: false, enterprise: { enterpriseKey }, profileId: 'small-2011-basic-v1',
      meta: { name: enterpriseKey, accounting_standard: '小企业会计准则', start_period: month }, ...args });
    assert.equal(response.isError, false, response.text);
    const account = db.prepare('SELECT account_set_id FROM import_enterprise_account_sets WHERE enterprise_key=?').get(enterpriseKey);
    assert.ok(account?.account_set_id, response.text);
    return account.account_set_id;
  }
  const id = await importBook(key, { paths: { openings: path, vouchers: voucherPath } });
  const version = (await exportReport(id, 'balance-sheet')).traceVersion;
  const opening = await cell(id, { version, kind: 'balance-sheet', row: 'cash', column: 'opening' });
  totals(opening, '2345.67', '2345.67', '0.00');
  assert.equal(opening.evidenceStatus, 'reviewable');
  assert.ok(opening.items[0].sources.some(s => s.row === 2 && s.column === 2 && s.selectedValue === '2,345.67'));
  const voucher = db.prepare('SELECT id FROM vouchers WHERE account_set_id=? AND number=12').get(id);
  const original = await field(id, { voucherId: voucher.id, field: 'debit', version, depth: 'recalculate' });
  assert.equal(original.status, 'reviewable');
  assert.deepEqual([original.value, original.calculation.result, original.calculation.difference], ['123.45','123.45','0.00']);
  assert.deepEqual(original.sources[0].location, { row: 3, column: 7 });
  const originalLink = await ok(http(id, 'report-trace/original', { version, originalId: original.sources[0].originalId }));
  assert.deepEqual(originalLink.vouchers.map(v => v.voucherId), [voucher.id]);
  const localSummary = await ok(http(id, 'report-trace/field', { version, voucherId: voucher.id, lineNo: 2, field: 'summary' }));
  assert.equal(localSummary.value, '合成旧账收入');
  assert.deepEqual(localSummary.sources.map(s => [s.row,s.column]), [[4,5]]);
  assert.deepEqual((await field(id, { voucherId: voucher.id, field: 'voucher_date', version })).sources[0].location, { row: 3, column: 2 });

  const textId = await importBook('TRACE-CSV-TEXT', { texts: { openings } });
  const textReport = await exportReport(textId, 'balance-sheet');
  const fromText = await cell(textId, { version: textReport.traceVersion, kind: 'balance-sheet', row: 'cash', column: 'opening' });
  totals(fromText, '2345.67', '2345.67', '0.00');
  assert.equal(fromText.evidenceStatus, 'missing');
  assert.deepEqual(fromText.items[0].sources, []);

  const incrementalKey = 'TRACE-CSV-INCREMENTAL';
  const incrCsv = file(incrementalKey, '期初.csv', openings);
  const incrId = await importBook(incrementalKey, { paths: { openings: incrCsv },
    source: { system: 'trace-test', enterpriseKey: incrementalKey }, mode: 'create', batchId: 'trace-csv-openings' }, 'book_import_incremental');
  const trace = (await exportReport(incrId, 'balance-sheet')).traceVersion;
  const incr = await cell(incrId, { version: trace, kind: 'balance-sheet', row: 'cash', column: 'opening' });
  assert.equal(incr.evidenceStatus, 'reviewable');
  assert.deepEqual(incr.items[0].sources.map(s => [s.row, s.column]), [[2,2], [2,3], [2,1]]);
});

test('正式季度包采用首个实有月份，缺月期初、金额列与原版一致', async () => {
  const end = '2026-03';
  for (const [key, start, registered, expected] of [
    ['TRACE-Q-LEADING', '2026-02', [end], [1000, null, 1000, 1000]],
    ['TRACE-Q-MIDDLE', month, [end], [1000, 1000, null, 1000]],
    ['TRACE-Q-TRAILING', month, ['2026-02'], [1000, 1000, 1000, null]],
  ]) {
    const id = set(key, start);
    const original = file(key, '交接.json', { bank: 1000, capital: 1000 });
    accounting.setOpeningBalances(id, [['1002','debit','/bank'], ['3001','credit','/capital']].map(([code, side, pointer]) => ({
      code, [side]: 1000, businessEvidence: { businessLabel: '建账交接', method: '逐行取值',
        mappings: [identity('/' + side, original, pointer)] },
    })));
    for (const p of registered) accounting.ensurePeriod(id, p);
    const client = await quarterClient(id, end);
    try {
      const published = await quarterCall(client, 'finance_quarter_review', { target: { accountSetId: id, period: end } });
      const bundle = JSON.parse(readFileSync(published.bundleRef, 'utf8'));
      assert.deepEqual(bundle.sheets.find(s => s.name === '资产负债表').rows.find(r => r[0] === '货币资金').slice(1), expected);
      const version = published.traceVersion, columns = ['opening', month, '2026-02', end], kind = 'balance-sheet';
      const grid = await ok(http(id, 'report-trace/grid', { version }));
      const cells = grid.sheets.find(s => s.kind === kind).rows.find(r => r.id === 'cash').cells;
      for (const [i, column] of columns.entries()) {
        const input = { version, edition: 'quarterly', period: end, row: 'cash', kind, column };
        const workbench = await cell(id, input), model = await quarterCall(client, 'finance_report_trace', { action: 'cell', accountSetId: id, ...input });
        const value = expected[i]?.toFixed(2) ?? null;
        assert.equal(cells[column], value);
        for (const result of [workbench, model]) {
          totals(result, value, value, value == null ? null : '0.00');
          assert.equal(result.evidenceStatus, value == null ? 'missing' : 'reviewable');
          assert.equal(result.items[0]?.sources[0]?.location, value == null ? undefined : '/bank');
        }
      }
      assert.equal((await cell(id, { version, period: end, kind, row: 'cash', column: 'opening' })).sourcePeriods[0].to,
        start === month ? '2025-12' : '2026-01');
      assert.equal(grid.sheets.find(s => s.kind === 'income-statement').rows[0].cells.quarter, null);
      assert.equal(grid.sheets.find(s => s.kind === 'cash-flow-statement').rows[0].cells.quarter, null);
    } finally { await client.close(); }
  }
});

async function quarterClient(id, period) {
  const { dbPath, scope } = resolveDirectFinanceTarget({ accountSetId: id, period });
  const session = join(root, 'bound-' + id + '.json');
  writeFileSync(session, JSON.stringify({ version: 'finance-business-session/1', databasePath: dbPath, scope, sourceRoot: originals }));
  const client = new McpStdioClient(mcpServer, { cwd: root, env: { ...process.env,
    FINANCE_MCP_PROFILE: 'direct', FINANCE_QUERY_DISCOVERY: 'canonical', FINANCE_REQUIRE_BOUND_READS: '1',
    FINANCE_API_BASE: 'http://127.0.0.1:' + port, FINANCE_BUSINESS_SESSION: session, FINANCE_REPORT_DIR: join(root, 'reports'),
  } }).start();
  await client.initialize('report-trace-quarter-test');
  return client;
}
async function quarterCall(client, name, args) {
  const response = await client.call(name, args);
  assert.equal(response.isError, false, response.text);
  return response.data;
}
async function localWrite(id, path, method, body) {
  const response = await fetch('http://127.0.0.1:' + port + '/api/account-sets/' + id + '/' + path, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(response.status, method === 'POST' ? 201 : 200, JSON.stringify(data));
  return data;
}

test('期初金额冲突、XLSX 两工作表定位和季度现金分录均可在两端核对', async () => {
  const key = 'TRACE-OPENING-CASH-XLSX', id = set(key), period = '2026-03';
  accounting.ensurePeriod(id, '2026-02');
  const first = file(key, '期初交接.json', { account: '1002', debit: '999.00' });
  const office = file(key, '报账.json', { date: '2026-03-16', total: 100 });
  accounting.setOpeningBalances(id, [{ code: '1002', debit: 1000 }, { code: '3001', credit: 1000 }]);
  const openingEvidence = mappings => ({ items: [{ code: '1002', debit: 1000,
    businessEvidence: { businessLabel: '交接核对', method: '逐栏校验', mappings } }] });
  const code = identity('/code', first, '/account'), debit = identity('/debit', first, '/debit');
  await localWrite(id, 'opening-balances', 'PUT', openingEvidence([code]));
  const codeVersion = (await exportReport(id, 'balance-sheet')).traceVersion;
  const getOpening = version => cell(id, { version, kind: 'balance-sheet', row: 'cash', column: 'opening' });
  const noAmount = await getOpening(codeVersion);
  totals(noAmount, '1000.00', '1000.00', '0.00');
  assert.equal(noAmount.evidenceStatus, 'missing');
  assert.ok(noAmount.gaps.includes('opening_amount_evidence_missing'));
  await localWrite(id, 'opening-balances', 'PUT', openingEvidence([code, debit]));
  const version = (await exportReport(id, 'balance-sheet')).traceVersion;
  const conflict = await getOpening(version);
  totals(conflict, '1000.00', '1000.00', '0.00');
  assert.equal(conflict.evidenceStatus, 'conflict');
  assert.ok(conflict.gaps.includes('opening_evidence_conflict'));
  assert.deepEqual(conflict.items[0].sources.map(s => [s.location,s.selectedValue,s.valueMatched]),
    [['/account','1002',true],['/debit','999.00',false]]);
  assert.equal((await getOpening(codeVersion)).evidenceStatus, 'missing');

  const { default: ExcelJS } = await import('exceljs');
  const book = new ExcelJS.Workbook(), workbook = join(originals, key, '双表同额.xlsx');
  for (const name of ['合成办公室甲','合成办公室乙']) {
    const sheet = book.addWorksheet(name);
    sheet.addRows([['金额'], [50]]);
  }
  await book.xlsx.writeFile(workbook);
  const split = await localWrite(id, 'vouchers', 'POST', {
    period, voucher_date: '2026-03-16', number: 13, status: 'posted',
    entries: [{ code: '5602', debit: 50 }, { code: '5602', debit: 50 }, { code: '1002', credit: 100 }],
    businessEvidence: { businessLabel: '两个部门', method: '分别取同一列', mappings: [
      identity('/voucher_date', office, '/date'), identity('/entries/2/credit', office, '/total'),
      ...['合成办公室甲','合成办公室乙'].map((sheet, i) => ({
        inputPointer: '/entries/' + i + '/debit', parameterLabel: '部门金额', transform: 'identity',
        sources: [{ path: workbook, sheet, row: 2, column: '金额' }],
      })),
    ] },
  });
  const local = await ok(http(id, 'report-trace/voucher', { voucherId: split.id }));
  assert.deepEqual(local.entries.slice(0,2).map(entry => entry.sources[0].sheet), ['合成办公室甲','合成办公室乙']);
  const positioned = [];
  for (const lineNo of [1, 2]) {
    const result = await field(id, { voucherId: split.id, lineNo, field: 'debit', depth: 'verify' });
    assert.equal(result.value, '50.00');
    assert.deepEqual(result.sources[0].location, { sheetIndex: lineNo, row: 2, column: 1 });
    assert.ok(!JSON.stringify(result).includes('合成办公室'));
    positioned.push(result.sources[0]);
  }
  assert.equal(positioned[0].originalId, positioned[1].originalId);
  assert.notEqual(positioned[0].positionId, positioned[1].positionId);

  const receipt = async (number, allocations, cash = 400, bank = 600, a = 450, b = 550) => {
    const path = file(key, '实收' + number + '.json', { date: '2026-03-15', cash, bank, total: 1000, a, b });
    return localWrite(id, 'vouchers', 'POST', { period, voucher_date: '2026-03-15', number, status: 'posted',
      entries: [{ code: '1001', debit: cash }, { code: '1002', debit: bank }, { code: '5001', credit: 1000 }],
      businessEvidence: { businessLabel: '两种收款方式', method: '按原件核实实收', mappings: [
        identity('/voucher_date', path, '/date'), identity('/entries/0/debit', path, '/cash'),
        identity('/entries/1/debit', path, '/bank'), identity('/entries/2/credit', path, '/total'),
      ], cashFlowAllocations: allocations.map(([item, amount, pointer]) => ({
        item, amount, sources: [ref(path, pointer)], reason: '按原件确认现金流用途',
      })) } });
  };
  const sales = '销售产成品、商品、提供劳务收到的现金', voucher = await receipt(12, [[sales, 1000, '/total']]);
  const client = await quarterClient(id, period);
  try {
    const query = { edition: 'quarterly', kind: 'cash-flow-statement', row: 'line:1', column: period, period };
    const build = () => quarterCall(client, 'finance_quarter_review', { target: { accountSetId: id, period } });
    const q = await build();
    const input = { ...query, version: q.traceVersion };
    const actual = await cell(id, input);
    totals(actual, '1000.00', '1000.00', '0.00');
    assert.deepEqual(actual.items.map(item => [item.voucher.voucherId, item.entryId, item.lineNo, item.pointer.field, item.amount, item.sources[0].location]), [
      [voucher.id, entryIds(voucher.id)[0], 1, 'debit', '400.00', '/cash'],
      [voucher.id, entryIds(voucher.id)[1], 2, 'debit', '600.00', '/bank'],
    ]);
    const model = await quarterCall(client, 'finance_report_trace', { action: 'cell', accountSetId: id, ...input, depth: 'explain' });
    assert.deepEqual(model.items.map(item => [item.lineNo, item.amount]), [[1,'400.00'],[2,'600.00']]);
    const missing = await cell(id, { ...input, row: 'line:6' });
    totals(missing, '0.00', '0.00', '0.00');
    assert.equal(missing.evidenceStatus, 'missing');
    assert.equal(missing.pageEvidenceStatus, 'reviewable');
    assert.ok(missing.gaps.includes('cash_flow_classification_missing'));
    const uncertain = await receipt(14, [[sales, 450, '/a'], ['收到其他与经营活动有关的现金', 550, '/b']]);
    const next = await build();
    const mixed = await cell(id, { ...query, version: next.traceVersion });
    totals(mixed, '1450.00', '1450.00', '0.00');
    const support = mixed.items.filter(item => item.voucher.voucherId === uncertain.id);
    assert.equal(support.length, 1);
    assert.equal(support[0].pointer, null);
    assert.equal(support[0].amount, '450.00');
    assert.equal(support[0].attribution, 'unresolved');
    assert.deepEqual(support[0].cashLines.map(line => [line.lineNo, line.field, line.amount]), [[1,'debit','400.00'],[2,'debit','600.00']]);
    assert.ok(mixed.gaps.includes('cash_line_attribution_unresolved'));

    const other = '收到其他与经营活动有关的现金';
    const whole = await receipt(15, [[sales, 410, '/a'], [sales, 590, '/b']], 310, 690, 410, 590);
    const equal = await receipt(16, [[sales, 500, '/cash'], [other, 500, '/bank']], 500, 500);
    const ambiguous = await receipt(17, [[sales, 500, '/a'], [other, 500, '/b']], 500, 500, 500, 500);
    const residual = await receipt(18, [[sales, 310, '/cash'], [other, 690, '/b']], 310, 690, 310, 690);
    const final = await build();
    const scoped = { ...query, version: final.traceVersion };
    const saleLines = await cell(id, scoped);
    const otherLines = await cell(id, { ...scoped, row: 'line:2' });
    const selection = (result, v) => result.items.filter(item => item.voucher.voucherId === v.id);
    const lineAmounts = (result, v) => selection(result, v).map(item => [item.pointer?.lineNo, item.amount]);
    totals(saleLines, '3760.00', '3760.00', '0.00');
    totals(otherLines, '2240.00', '2240.00', '0.00');
    totals(await cell(id, { ...scoped, row: 'line:7' }), '6000.00', '6000.00', '0.00');
    assert.deepEqual(lineAmounts(saleLines, whole), [[1,'310.00'],[2,'690.00']]);
    assert.ok(selection(saleLines, whole).every(item => item.sources.some(s => s.location === '/a')
      && item.sources.some(s => s.location === '/b')));
    assert.deepEqual(lineAmounts(saleLines, equal), [[1,'500.00']]);
    assert.deepEqual(lineAmounts(otherLines, equal), [[2,'500.00']]);
    assert.equal(selection(saleLines, equal)[0].sources[0].location, '/cash');
    assert.equal(selection(otherLines, equal)[0].sources[0].location, '/bank');
    assert.deepEqual(lineAmounts(saleLines, residual), [[1,'310.00']]);
    assert.deepEqual(lineAmounts(otherLines, residual), [[2,'690.00']]);
    const bank = selection(otherLines, residual)[0];
    assert.equal(bank.entryId, entryIds(residual.id)[1]);
    assert.equal(bank.pointer.field, 'debit');
    assert.equal(bank.attribution, 'identified');
    assert.deepEqual(bank.evidenceGaps, []);
    assert.ok(bank.sources.some(source => source.location === '/b'));
    for (const result of [saleLines, otherLines]) {
      assert.deepEqual(lineAmounts(result, ambiguous), [[undefined,'500.00']]);
      assert.deepEqual(selection(result, ambiguous)[0].cashLines.map(line => line.lineNo), [1,2]);
      assert.equal(selection(result, ambiguous)[0].attribution, 'unresolved');
    }
    const agent = await quarterCall(client, 'finance_report_trace', {
      action: 'cell', accountSetId: id, ...scoped, depth: 'recalculate',
    });
    assert.deepEqual(lineAmounts(agent, whole), [[1,'310.00'],[2,'690.00']]);
    assert.deepEqual(selection(agent, whole)[0].flowCalculation.operands.classifiedParts, ['410.00','590.00']);
    assert.equal(agent.calculation.difference, '0.00');
  } finally { await client.close(); }
});

test('报表格模型投影保护自定义科目名称，金额、候选和本机原版定位仍可查', async () => {
  const key = 'TRACE-CELL-PRIVATE-NAME', id = set(key);
  const secret = '合成客户自定义科目甲', firstRow = 'operating:500101';
  for (const [code, amount] of [['500101', 21.78], ['500102', 8.22]]) {
    await localWrite(id, 'accounts', 'POST', { code, name: secret, category: '损益', direction: 'credit' });
    journal(id, key, { from: code, to: '1002', amount });
  }
  const kind = 'cash-flow-statement', version = (await exportReport(id, kind)).traceVersion;
  const request = { version, kind, period: month, column: 'current' };
  const invoke = args => tool({ accountSetId: id, action: 'cell', ...request, ...args });
  const workbench = await cell(id, { ...request, row: firstRow });
  totals(workbench, '21.78', '21.78', '0.00');
  assert.equal(workbench.label, secret);
  const original = workbench.items[0].sources[0];
  let reference;
  for (const depth of [undefined, 'explain', 'verify', 'recalculate']) {
    const model = await invoke({ row: firstRow, ...(depth && { depth }) });
    totals(model, '21.78', '21.78', '0.00');
    assert.equal(model.label, '经营活动 · 科目 500101');
    assert.equal(model.localLabel, true);
    const item = model.items[0];
    assert.equal(item.lineNo, 2);
    assert.equal(item.accountCode, '500101');
    assert.equal(item.sources[0].positionId, original.positionId);
    assert.equal(item.sources[0].originalId, original.originalId);
    assert.ok(!JSON.stringify(model).includes(secret));
    reference = model.localReview;
    if (depth === 'recalculate') {
      assert.equal(model.calculation.recalculated, '21.78');
      assert.equal(model.calculation.difference, '0.00');
    }
  }
  const byName = await invoke({ row: secret, depth: 'explain' });
  assert.equal(byName.status, 'ambiguous');
  assert.deepEqual(byName.candidates.map(candidate => [candidate.row, candidate.label, candidate.localLabel]),
    [[firstRow, '经营活动 · 科目 500101', true], ['operating:500102', '经营活动 · 科目 500102', true]]);
  assert.equal(byName.candidates[0].localReview, reference);
  assert.ok(!JSON.stringify(byName).includes(secret));
  const path = new URL(reference, 'http://127.0.0.1:' + port);
  const params = Object.fromEntries(path.searchParams);
  assert.deepEqual(params, { trace: 'cell', set: String(id), version, kind, row: firstRow, column: 'current' });
  assert.equal((await cell(id, { ...request, row: params.row })).label, secret);
  const fixed = await invoke({ row: 'subtotal:operating' });
  assert.equal(fixed.label, '经营活动净额');
  totals(fixed, '30.00', '30.00', '0.00');
  assert.equal(fixed.localLabel, undefined);

  if (process.env.REPORT_TRACE_BROWSER) {
    const browser = await openTraceBrowser(process.env.REPORT_TRACE_BROWSER, join(root, 'cell-name-browser'), path.href);
    try {
      const observed = await browser.evaluate(`(async () => {
        for(let i=0;i<200;i++){
          const dialog=document.querySelector('dialog[open].trace-dialog');
          if(dialog?.querySelector('[data-trace-pages]')?.textContent)return [dialog.querySelector('h3').textContent,
            [...dialog.querySelectorAll('.trace-summary dd')].slice(3,6).map(x=>x.textContent)];
          await new Promise(r=>setTimeout(r,30));
        }
        throw Error(document.body.innerText.slice(-350));
      })()`);
      assert.deepEqual(observed, [secret + ' · 本期发生', ['21.78','21.78','0.00']]);
    } finally { await browser.close(); }
  }
});

test('工作台文件选择和 MCP 文件字节导入保留文件摘要、已采用值及物理行列', async () => {
  const csv = '\uFEFF科目编码,借方,贷方\r\n1002,2468.91,0\r\n3001,0,2468.91\r\n';
  const bytes = Buffer.from(csv), digest = createHash('sha256').update(bytes).digest('hex');
  const key = 'TRACE-WORKBENCH-UPLOAD', name = '交接期初.csv';
  const filePath = file(key, name, csv);
  const meta = '账套名称,' + key + '\r\n会计准则,小企业会计准则\r\n启用期间,' + month + '\r\n';
  const origin = 'http://127.0.0.1:' + port;
  const getAccount = enterpriseKey => db.prepare('SELECT account_set_id FROM import_enterprise_account_sets WHERE enterprise_key=?')
    .get(enterpriseKey)?.account_set_id;
  if (process.env.REPORT_TRACE_BROWSER) {
    const browser = await openTraceBrowser(process.env.REPORT_TRACE_BROWSER, join(root, 'upload-browser'), origin + '/');
    try {
      const result = await browser.evaluate(`(async () => {
        const pick=id=>document.querySelector(id);
        const wait=async fn=>{for(let i=0;i<200;i++){const item=fn();if(item)return item;await new Promise(r=>setTimeout(r,25))}throw Error(document.body.innerText.slice(-450))};
        await wait(()=>pick('#btnImportSet')?.onclick);
        pick('#btnImportSet').click();
        pick('#impEnterpriseKey').value=${JSON.stringify(key)};
        for(const [input, text, name] of [['#impMeta', ${JSON.stringify(meta)}, '账套.csv'], ['#impOpenings', ${JSON.stringify(csv)}, ${JSON.stringify(name)}]]){
          const transfer=new DataTransfer();
          transfer.items.add(new File([text],name,{type:'text/csv'}));
          pick(input).files=transfer.files;
          pick(input).dispatchEvent(new Event('change',{bubbles:true}));
        }
        pick('#impPreview').click();
        await wait(()=>!pick('#impConfirm')?.disabled && pick('#impResult')?.textContent.includes('预检通过'));
        return pick('#impResult').textContent;
      })()`);
      assert.match(result, /期初 2/);
      assert.equal(getAccount(key), undefined);
      await browser.evaluate(`(async () => {
        document.querySelector('#impConfirm').click();
        for(let i=0;i<200;i++){
          if(!document.querySelector('#impConfirm'))return true;
          await new Promise(r=>setTimeout(r,25));
        }
        throw Error(document.body.innerText.slice(-450));
      })()`);
    } finally { await browser.close(); }
  } else {
    const upload = { files: { meta: Buffer.from(meta).toString('base64'), openings: bytes.toString('base64') },
      fileNames: { openings: name }, encoding: 'utf-8', enterprise: { enterpriseKey: key } };
    const submit = path => fetch(origin + path, { method: 'POST', headers: { 'content-type':'application/json' },
      body: JSON.stringify({ ...upload, dryRun: false }) });
    const preview = await (await submit('/api/import/parse')).json();
    assert.ok(preview.validation.ok);
    assert.equal(getAccount(key), undefined);
    assert.equal((await submit('/api/import/account-set')).status, 201);
  }
  const id = getAccount(key);
  assert.ok(id);
  const query = { kind: 'balance-sheet', row: 'cash', column: 'opening' };
  const uploadVersion = (await exportReport(id, 'balance-sheet')).traceVersion;
  const linked = await cell(id, { ...query, version: uploadVersion });
  totals(linked, '2468.91','2468.91','0.00');
  const exact = linked.items[0].sources.find(s => s.inputPointer === '/debit');
  assert.equal(linked.evidenceStatus, 'reviewable');
  assert.deepEqual([exact.sha256, exact.row,exact.column,exact.selectedValue,exact.fileName], [digest,2,2,'2468.91',name]);
  const download = await http(id, 'report-trace/original', { version: uploadVersion, originalId: exact.originalId, open: 1 });
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  renameSync(filePath, filePath + '.offline');
  assert.equal((await cell(id, { ...query, version: uploadVersion })).evidenceStatus, 'original_unavailable');

  const mcpKey = 'TRACE-MCP-UPLOAD', openingBase64 = bytes.toString('base64');
  const imported = await mcp.call('legacy_book_import', { dryRun: false, enterprise: { enterpriseKey: mcpKey },
    meta: { name: mcpKey, accounting_standard: '小企业会计准则', start_period: month }, files: { openings: openingBase64 } });
  assert.equal(imported.isError, false, imported.text);
  const mcpId = getAccount(mcpKey);
  const mcpVersion = (await exportReport(mcpId, 'balance-sheet')).traceVersion;
  const noPath = await cell(mcpId, { ...query, version: mcpVersion });
  totals(noPath, '2468.91','2468.91','0.00');
  const detached = noPath.items[0].sources.find(s => s.inputPointer === '/debit');
  assert.deepEqual([detached.sha256,detached.row,detached.column,detached.selectedValue,detached.status],
    [digest,2,2,'2468.91','original_unavailable']);
  assert.equal(noPath.evidenceStatus, 'original_unavailable');
  const revert = await ok(http(mcpId, 'report-trace/original', { version: mcpVersion, originalId: detached.originalId }));
  assert.deepEqual(revert.openings, ['1002','3001']);
  assert.equal((await http(mcpId, 'report-trace/original', { version: mcpVersion, originalId: detached.originalId, open: 1 })).status, 410);
  assert.equal((await http(id, 'report-trace/original', { version: uploadVersion, originalId: detached.originalId })).status, 404);
  const model = await tool({ action: 'cell', accountSetId: mcpId, period: month, ...query, version: mcpVersion });
  assert.deepEqual(model.items[0].sources.find(s => s.inputPointer === '/debit').location, { row: 2, column: 2 });
  const audit = readdirSync(process.env.FINANCE_AUDIT_DIR, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(entry => {
    try { return [JSON.parse(readFileSync(join(process.env.FINANCE_AUDIT_DIR, entry.name, 'input.json'), 'utf8'))]; }
    catch { return []; }
  }).find(input => input?.enterprise?.enterpriseKey === mcpKey);
  assert.equal(audit?.files?.openings?.submittedBase64Sha256, createHash('sha256').update(openingBase64).digest('hex'));
  assert.ok(!JSON.stringify(audit).includes(openingBase64));
});

test('期初同一金额保留主来源与银行确认函，原件反查及离线状态独立于金额', async () => {
  const key = 'TRACE-OPENING-CORROBORATION', id = set(key);
  const primary = file(key, '交接明细.json', { code: '1002', opening: '777.77' });
  const secondary = file(key, '银行确认函.json', { closing: '777.77' });
  await localWrite(id, 'opening-balances', 'PUT', { items: [
    { code: '1002', debit: 777.77, businessEvidence: {
      businessLabel: '合成交接', method: '按交接单核对银行确认函',
      mappings: [identity('/code', primary, '/code'), identity('/debit', primary, '/opening', [ref(secondary, '/closing')])],
    } },
    { code: '3001', credit: 777.77 },
  ] });
  const version = (await exportReport(id, 'balance-sheet')).traceVersion;
  const query = { version, kind: 'balance-sheet', row: 'cash', column: 'opening' };
  const result = await cell(id, query);
  totals(result, '777.77','777.77','0.00');
  assert.equal(result.totalCount, 1);
  const check = result.items[0].sources.find(s => s.location === '/closing');
  assert.deepEqual([check.role,check.status,check.selectedValue], ['corroboration','reviewable','777.77']);
  assert.deepEqual(result.items[0].sources.map(s => s.location), ['/code','/opening','/closing']);
  assert.deepEqual((await ok(http(id, 'report-trace/original', { version, originalId: check.originalId }))).openings, ['1002']);
  renameSync(secondary, secondary + '.offline');
  const offline = await tool({ ...query, action: 'cell', accountSetId: id, period: month });
  totals(offline, '777.77','777.77','0.00');
  assert.equal(offline.evidenceStatus, 'original_unavailable');
  assert.equal(offline.totalCount, 1);
  assert.deepEqual(offline.items[0].sources.map(s => [s.location,s.status]),
    [['/code','reviewable'],['/opening','reviewable'],['/closing','original_unavailable']]);
});

test('工作台 JSON 文件保留原件摘要和期初／凭证字段位置，并沿用制证校验', async () => {
  const origin = 'http://127.0.0.1:' + port, key = 'TRACE-NATIVE-JSON';
  const filename = '原始账套.json', opening = [{ code: '1002', debit: 2468.91 }, { code: '3001', credit: 2468.91 }];
  const payload = { account_set: { name: key, accounting_standard: '小企业会计准则', start_period: month },
    opening_balances: opening };
  const raw = '\uFEFF' + JSON.stringify(payload, null, 2), hash = value => createHash('sha256').update(value).digest('hex');
  const path = file(key, filename, raw);
  const imported = enterpriseKey => db.prepare('SELECT account_set_id FROM import_enterprise_account_sets WHERE enterprise_key=?')
    .get(enterpriseKey)?.account_set_id;
  const submit = (enterpriseKey, input, dryRun = false) => fetch(origin + '/api/import/account-set', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...input, enterprise: { enterpriseKey }, dryRun }),
  });
  const jsonFile = (content, name = filename) => ({ jsonFile: { name, base64: Buffer.from(content).toString('base64') } });

  if (process.env.REPORT_TRACE_BROWSER) {
    const browser = await openTraceBrowser(process.env.REPORT_TRACE_BROWSER, join(root, 'json-upload-browser'), origin + '/');
    try {
      await browser.evaluate(`(async () => {
        const pick=id=>document.querySelector(id);
        const wait=async fn=>{for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,25))}throw Error(document.body.innerText.slice(-430))};
        await wait(()=>pick('#btnImportSet')?.onclick);
        pick('#btnImportSet').click();
        pick('#impEnterpriseKey').value=${JSON.stringify(key)};
        const transfer=new DataTransfer();
        transfer.items.add(new File([${JSON.stringify(raw)}],${JSON.stringify(filename)},{type:'application/json'}));
        pick('#impJson').files=transfer.files;
        pick('#impJson').dispatchEvent(new Event('change',{bubbles:true}));
        pick('#impPreview').click();
        await wait(()=>!pick('#impConfirm')?.disabled&&pick('#impResult')?.textContent.includes('预检通过'));
      })()`);
      assert.equal(imported(key), undefined);
      await browser.evaluate(`(async () => {
        document.querySelector('#impConfirm').click();
        for(let i=0;i<200;i++){if(!document.querySelector('#impConfirm'))return;await new Promise(r=>setTimeout(r,25))}
        throw Error(document.body.innerText.slice(-430));
      })()`);
    } finally { await browser.close(); }
  } else {
    assert.equal((await submit(key, jsonFile(raw), true)).status, 201);
    assert.equal(imported(key), undefined);
    assert.equal((await submit(key, jsonFile(raw))).status, 201);
  }
  const id = imported(key);
  assert.ok(id);
  const open = async id => cell(id, { version: (await exportReport(id, 'balance-sheet')).traceVersion,
    kind: 'balance-sheet', row: 'cash', column: 'opening' });
  const got = await open(id);
  totals(got, '2468.91','2468.91','0.00');
  const selected = got.items[0].sources.find(source => source.inputPointer === '/debit');
  assert.deepEqual([selected.sha256,selected.location,selected.selectedValue,selected.status],
    [hash(raw),'/opening_balances/0/debit',2468.91,'reviewable']);
  const download = await http(id, 'report-trace/original', { version: got.version, originalId: selected.originalId, open: 1 });
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), Buffer.from(raw));
  renameSync(path, path + '.offline');
  assert.equal((await cell(id, { version: got.version, kind:'balance-sheet',row:'cash',column:'opening' })).evidenceStatus, 'original_unavailable');
  const detachedKey = 'TRACE-DETACHED-JSON', detachedText = JSON.stringify({ ...payload, account_set: { ...payload.account_set, name: detachedKey } });
  assert.equal((await submit(detachedKey, jsonFile(detachedText))).status, 201);
  const detached = await open(imported(detachedKey));
  assert.equal(detached.evidenceStatus, 'original_unavailable');
  assert.deepEqual(detached.items[0].sources.filter(s => s.inputPointer === '/debit').map(s => [s.sha256,s.location,s.selectedValue]),
    [[hash(detachedText),'/opening_balances/0/debit',2468.91]]);

  const payloadKey = 'TRACE-PLAIN-JSON-PAYLOAD';
  assert.equal((await submit(payloadKey, { payload: { ...payload, account_set: { ...payload.account_set, name: payloadKey } } })).status, 201);
  assert.deepEqual((await open(imported(payloadKey))).items[0].sources, []);

  const voucherKey = 'TRACE-JSON-VOUCHER', date = '2026-01-20', memo = '合成 JSON 凭证摘要';
  const original = file(voucherKey, '原生收款依据.json', { date, amount: 45.67 });
  const voucher = { period: month, date, number: 12, summary: memo, entries: [
    { code: '1002', debit: 45.67, summary: memo }, { code: '5001', credit: 45.67 },
  ] };
  const subject = { ...payload, account_set: { ...payload.account_set, name: voucherKey }, vouchers: [voucher] };
  const noEvidence = await submit(voucherKey, jsonFile(JSON.stringify(subject)));
  assert.equal(noEvidence.status, 400);
  assert.equal((await noEvidence.json()).error, 'posting_needs_review');
  assert.equal(imported(voucherKey), undefined);
  voucher.businessEvidence = { businessLabel: '合成收款', method: '按核准原件制证',
    mappings: [identity('/voucher_date', original, '/date'), identity('/entries/0/debit', original, '/amount'), identity('/entries/1/credit', original, '/amount')] };
  const voucherSource = JSON.stringify(subject);
  file(voucherKey, filename, voucherSource);
  assert.equal((await submit(voucherKey, jsonFile(voucherSource))).status, 201);
  const vId = imported(voucherKey), v = db.prepare('SELECT id FROM vouchers WHERE account_set_id=? AND number=12').get(vId);
  const version = (await exportReport(vId, 'income-statement')).traceVersion;
  const value = await field(vId, { voucherId: v.id, version, field: 'debit', depth: 'recalculate' });
  assert.deepEqual([value.value,value.calculation.result,value.calculation.difference], ['45.67','45.67','0.00']);
  assert.ok(value.sources.some(source => source.sha256 === hash(voucherSource) && source.location === '/vouchers/0/entries/0/debit'));
  const local = await ok(http(vId, 'report-trace/field', { version, voucherId: v.id, lineNo: 1, field: 'summary' }));
  assert.equal(local.value, memo);
  assert.deepEqual(local.sources.map(s => [s.location,s.selectedValue]), [['/vouchers/0/entries/0/summary',memo]]);
  assert.equal((await field(vId, { voucherId: v.id, version, field: 'summary' })).value, null);
});

test('同一笔期初合并上传文件、主据及佐证，精确原件重复时保持一份', async () => {
  const origin = 'http://127.0.0.1:' + port;
  for (const type of ['combined','duplicate','conflict','only-explicit','only-file']) {
    const key = 'TRACE-OPENING-' + type, dir = join(originals,key);
    const filename = '整账交接.json', inputPath = join(dir,filename);
    const main = file(key, '交接明细.json', { opening: type === 'conflict' ? '777.76' : '777.77' });
    const confirmation = file(key, '银行确认函.json', { closing: '777.77' });
    const duplicate = type === 'duplicate', explicit = type !== 'only-file', upload = type !== 'only-explicit';
    const fieldRef = ref(inputPath, '/opening_balances/0/debit');
    const input = { account_set: { name: key, start_period: month, accounting_standard: '小企业会计准则' },
      opening_balances: [{
        code: '1002', debit: 777.77,
        ...(explicit ? { businessEvidence: { businessLabel: '合成建账交接', method: '核对原件金额',
          mappings: [identity('/debit', duplicate ? inputPath : main, duplicate ? fieldRef.jsonPointer : '/opening',
            duplicate ? [fieldRef, ref(confirmation, '/closing'), ref(confirmation, '/closing')] : [ref(confirmation, '/closing')])] },
        } : {}),
      }, { code: '3001', credit: 777.77 }] };
    const submitted = JSON.stringify(input);
    file(key, filename, submitted);
    const request = upload ? { jsonFile: { name: filename, base64: Buffer.from(submitted).toString('base64') } } : { payload: input };
    const imported = await fetch(origin + '/api/import/account-set', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, enterprise: { enterpriseKey: key }, dryRun: false }) });
    const result = await imported.json();
    assert.equal(imported.status, 201, JSON.stringify(result));
    const id = result.created.id, version = (await exportReport(id, 'balance-sheet')).traceVersion;
    const data = await cell(id, { version, kind: 'balance-sheet', row: 'cash', column: 'opening' });
    totals(data, '777.77','777.77','0.00');
    assert.equal(data.totalCount, 1);
    assert.equal(data.evidenceStatus, type === 'conflict' ? 'conflict' : 'reviewable');
    const proofs = data.items[0].sources.filter(s => s.inputPointer === '/debit');
    assert.deepEqual(proofs.map(p => p.location), [
      ...(upload ? ['/opening_balances/0/debit'] : []),
      ...(explicit && !duplicate ? ['/opening'] : []),
      ...(explicit ? ['/closing'] : []),
    ]);
    for (const proof of proofs) {
      const expectedFile = proof.location === '/opening_balances/0/debit' ? inputPath : proof.location === '/opening' ? main : confirmation;
      assert.equal(proof.sha256, createHash('sha256').update(readFileSync(expectedFile)).digest('hex'));
      const reverse = await ok(http(id, 'report-trace/original', { version, originalId: proof.originalId }));
      assert.deepEqual(reverse.openings, proof.location === '/opening_balances/0/debit' ? ['1002','3001'] : ['1002']);
    }
  }
});

test('期初逐项留存可读依据并披露写入时缺件，金额仍只计一次', async () => {
  const origin = 'http://127.0.0.1:' + port;
  for (const mode of ['only-primary','only-corroboration','all-missing','conflict','incomplete','no-evidence','file-only']) {
    const key = 'TRACE-OPENING-GAP-' + mode;
    const primary = file(key, '交接明细.json', { opening: mode === 'conflict' ? '700.00' : '777.77', account: '1002' });
    const bank = file(key, '银行确认函.json', { closing: '777.77' });
    const noPrimary = ['only-corroboration','all-missing'].includes(mode);
    const noCorroboration = ['only-primary','all-missing','conflict'].includes(mode);
    if (noPrimary) renameSync(primary, primary + '.offline');
    if (noCorroboration) renameSync(bank, bank + '.offline');

    const evidence = { businessLabel: '合成期初交接', method: '逐项核对原件',
      mappings: [identity('/debit', primary, '/opening', [ref(bank, '/closing')])] };
    if (mode === 'incomplete') evidence.mappings.push({
      inputPointer: '/code', parameterLabel: '科目', sources: [ref(primary, '/account')],
    });
    const explicit = !['no-evidence','file-only'].includes(mode);
    const payload = { account_set: { name: key, start_period: month, accounting_standard: '小企业会计准则' },
      opening_balances: [{ code: '1002', debit: 777.77, ...(explicit ? { businessEvidence: evidence } : {}) },
        { code: '3001', credit: 777.77 }] };
    const filename = '整账交接.json', input = JSON.stringify(payload);
    file(key, filename, input);
    const upload = mode !== 'no-evidence';
    const response = await fetch(origin + '/api/import/account-set', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...(upload ? { jsonFile: { name: filename, base64: Buffer.from(input).toString('base64') } }
        : { payload }), enterprise: { enterpriseKey: key }, dryRun: false }),
    });
    const result = await response.json();
    assert.equal(response.status, 201, JSON.stringify(result));
    const id = result.created.id, version = (await exportReport(id, 'balance-sheet')).traceVersion;
    const query = { version, kind: 'balance-sheet', row: 'cash', column: 'opening' };
    const detail = await cell(id, query);
    totals(detail, '777.77','777.77','0.00');
    assert.equal(detail.totalCount, 1);
    const status = mode === 'conflict' ? 'conflict' : mode === 'file-only' ? 'reviewable' : 'missing';
    const [item] = detail.items;
    assert.equal(item.evidenceStatus, status);
    assert.equal(detail.evidenceStatus, status);
    assert.equal(detail.pageEvidenceStatus, status);
    const expected = [
      ...(noPrimary ? ['opening_primary_source_not_captured'] : []),
      ...(noCorroboration ? ['opening_corroboration_not_captured'] : []),
      ...(mode === 'conflict' ? ['opening_evidence_conflict'] : []),
      ...(mode === 'incomplete' ? ['opening_evidence_capture_incomplete'] : []),
      ...(mode === 'no-evidence' ? ['opening_amount_evidence_missing'] : []),
    ];
    assert.deepEqual(new Set(item.evidenceGaps), new Set(expected));
    for (const gap of expected) assert.ok(detail.gaps.includes(gap));
    if (!upload) assert.deepEqual(item.sources, []);
    if (upload) {
      const source = item.sources.find(proof => proof.location === '/opening_balances/0/debit');
      assert.equal(source.selectedValue, 777.77);
      const reverse = await ok(http(id, 'report-trace/original', { version, originalId: source.originalId }));
      assert.deepEqual(reverse.openings, ['1002','3001']);
    }
    if (!explicit) continue;

    const actual = item.sources.find(proof => proof.location === '/opening');
    const corroboration = item.sources.find(proof => proof.location === '/closing');
    assert.equal(corroboration.role, 'corroboration');
    if (!noPrimary) {
      assert.equal(actual.selectedValue, mode === 'conflict' ? '700.00' : '777.77');
      assert.equal(actual.valueMatched, mode !== 'conflict');
    }
    if (!noCorroboration) assert.equal(corroboration.selectedValue, '777.77');
    for (const unread of [noPrimary && actual, noCorroboration && corroboration].filter(Boolean)) {
      assert.equal(unread.issue, 'finance_evidence_source_unavailable');
      assert.equal(unread.status, 'missing');
      for (const key of ['sha256','originalId','selectedValue']) assert.equal(Object.hasOwn(unread,key),false);
    }
    const agent = await tool({ ...query, action: 'cell', accountSetId: id, period: month, view: 'gaps' });
    totals(agent, '777.77','777.77','0.00');
    assert.equal(agent.evidenceStatus, status);
    assert.deepEqual(new Set(agent.items[0].evidenceGaps), new Set(expected));
    if (noCorroboration) {
      const source = agent.items[0].sources.find(proof => proof.location === '/closing');
      assert.equal(source.status, 'missing');
      assert.equal(source.role, 'corroboration');
      assert.equal(Object.hasOwn(source, 'fileName'), false);
      renameSync(bank + '.offline', bank);
      const restored = await cell(id, query);
      assert.ok(restored.items[0].evidenceGaps.includes('opening_corroboration_not_captured'));
      assert.equal(restored.items[0].sources.find(proof => proof.location === '/closing').sha256, undefined);
    }
  }
});
