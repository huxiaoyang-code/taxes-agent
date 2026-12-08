
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
const { assertSupportedDatabaseConnection, createBackup, verifyBackup, SNAPSHOT_FILE } = await import('../server/local-backup.mjs');
const { syntheticVoucherEvidence } = await import('./helpers/synthetic-posting-evidence.mjs');
const month = '2026-01';
const workbench = fileURLToPath(new URL('../server/server.mjs', import.meta.url));
const mcpServer = fileURLToPath(new URL('../../05-reconstruction/codex/mcp/finance-mcp/server.mjs', import.meta.url));
const set = key => accounting.createAccountSet({ name: key, start_period: month, enterprise: { enterpriseKey: key } }).id;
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
    FINANCE_API_BASE: 'http://127.0.0.1:9', FINANCE_BUSINESS_SESSION: '', FINANCE_REQUIRE_BOUND_READS: '0',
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
const state = id => JSON.stringify(db.prepare('SELECT v.id,v.status,e.id,e.debit,e.credit FROM vouchers v JOIN voucher_entries e ON e.voucher_id=v.id WHERE v.account_set_id=? ORDER BY v.id,e.id').all(id));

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
  const turned = accounting.carryForwardProfit(id, month).voucher;
  const carried = await field(id, { voucherId: turned.id, lineNo: turned.entries.length, depth: 'recalculate' });
  assert.equal(carried.value, '286.67');
  assert.equal(carried.calculation.result, '286.67');
  assert.equal(carried.calculation.difference, '0.00');
  const after = (await exportReport(id, 'income-statement')).traceVersion;
  const profit = await cell(id, { version: after, row: '净利润', column: '本期发生' });
  totals(profit, '286.67', '286.67', '0.00');
  assert.ok(profit.items.every(item => item.voucher.voucherId !== turned.id));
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