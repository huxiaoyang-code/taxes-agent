// 只创建新临时合成账库。运行后在指定的证据目录保留逐次样本，账库和浏览器配置随测试清理。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { openTraceBrowser } from '../test/helpers/report-trace-browser.mjs';
import { fileURLToPath } from 'node:url';
import { McpStdioClient } from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';

const [outPath, chromePath] = process.argv.slice(2);
if (!outPath || !isAbsolute(outPath) || !chromePath || !isAbsolute(chromePath)) {
  throw Error('用法：node scripts/benchmark-report-trace.mjs <新建证据目录绝对路径> <Chromium 程序绝对路径>');
}
const output = resolve(outPath);
mkdirSync(output, { recursive: false });
const root = mkdtempSync(join(tmpdir(), 'report-trace-million-')), data = join(root, 'data');
const originals = join(root, 'originals');
mkdirSync(originals);
process.env.WORKBENCH_DATA_DIR = data;
process.env.FINANCE_SOURCE_ROOT = originals;
process.env.FINANCE_DATABASE_PATH = join(data, 'workbench.db');
process.env.FINANCE_AUDIT_DIR = join(root, 'audit');
const { db } = await import('../server/db.mjs');
const { createAccountSet } = await import('../server/accounting.mjs');
const { formatCents } = await import('../server/money.mjs');
const { installReportTrace } = await import('../server/report-trace-schema.mjs');
const period = '2026-01', voucherCount = 500_000, chunkSize = 1000, seed = 20261208;
const date = n => period + '-' + String(n % 28 + 1).padStart(2, '0');
const shapes = [[1002,5001,1000], [5602,1002,250], [1601,1002,125], [1002,2001,375]];
const cash = cents => formatCents(BigInt(cents));
const hash = value => createHash('sha256').update(value).digest('hex');
const evidence = (group, sample) => appendFileSync(join(output, group + '.jsonl'), JSON.stringify(sample) + '\n');
let state = seed;
const random = n => {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return Math.floor(state / 4294967296 * n);
};

function insertJournal(id) {
  const start = performance.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    installReportTrace(db);
    const numberSeries = 'WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<?)';
    db.prepare(numberSeries + ` INSERT INTO vouchers(id,account_set_id,period,voucher_date,word,number,summary,status,kind,created_at)
      SELECT n,?,?,printf('2026-01-%02d',n%28+1),'记',n,'合成业务','posted','normal','2026-01-31T12:00:00.000Z' FROM seq`).run(voucherCount, id, period);
    db.prepare(`WITH lines(line_no) AS (VALUES(1),(2))
      INSERT INTO voucher_entries(id,voucher_id,line_no,code,summary,debit,credit)
      SELECT v.id*2+line_no-2,v.id,line_no,
        CASE line_no WHEN 1 THEN CASE v.id%4 WHEN 0 THEN '1002' WHEN 1 THEN '5602' WHEN 2 THEN '1601' ELSE '1002' END
          ELSE CASE v.id%4 WHEN 0 THEN '5001' WHEN 1 THEN '1002' WHEN 2 THEN '1002' ELSE '2001' END END,
        '合成业务',
        CASE WHEN line_no=1 THEN CASE v.id%4 WHEN 0 THEN 10.00 WHEN 1 THEN 2.50 WHEN 2 THEN 1.25 ELSE 3.75 END ELSE 0 END,
        CASE WHEN line_no=2 THEN CASE v.id%4 WHEN 0 THEN 10.00 WHEN 1 THEN 2.50 WHEN 2 THEN 1.25 ELSE 3.75 END ELSE 0 END
      FROM vouchers v CROSS JOIN lines WHERE v.account_set_id=?`).run(id);
    const basis = db.prepare(`INSERT INTO report_trace_voucher_basis VALUES(?,?,?)`);
    const original = db.prepare(`INSERT INTO report_trace_originals VALUES(?,0,?,?,?)`);
    for (let index = 0; index < voucherCount; index += chunkSize) {
      const values = Array.from({ length: chunkSize }, (_, i) => {
        const n = index + i + 1;
        return { amount: cash(shapes[n % 4][2]), date: date(n) };
      });
      const document = JSON.stringify({ transactions: values });
      const fileName = '合成凭证-' + index + '.json', path = join(originals, fileName), sha256 = hash(document);
      writeFileSync(path, document);
      const base = { originalId: hash(JSON.stringify([path, sha256])), path, fileName, sha256, format: 'json', bytes: Buffer.byteLength(document) };
      for (const [i, item] of values.entries()) {
        const n = index + i + 1;
        const amount = { ...base, location: '/transactions/' + i + '/amount', selectedValue: item.amount };
        const sourceDate = { ...base, location: '/transactions/' + i + '/date', selectedValue: item.date };
        const mappings = [
          { inputPointer: '/entries/0/debit', transform: 'identity', sources: [amount], valueMatched: true },
          { inputPointer: '/entries/1/credit', transform: 'identity', sources: [amount], valueMatched: true },
          { inputPointer: '/voucher_date', transform: 'identity', sources: [sourceDate], valueMatched: true },
        ];
        basis.run(id, n, JSON.stringify({ mappings }));
        original.run(id, base.originalId, n, JSON.stringify(amount));
      }
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  const entries = db.prepare('SELECT COUNT(*) n FROM voucher_entries').get().n;
  assert.equal(entries, 1_000_000);
  return { entries, vouchers: voucherCount, fixtureMs: performance.now() - start };
}

function startWorkbench() {
  const path = fileURLToPath(new URL('../server/server.mjs', import.meta.url));
  const child = spawn(process.execPath, [path], {
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', NODE_NO_WARNINGS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const ready = new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', chunk => {
      out += chunk;
      const match = /127\.0\.0\.1:(\d+)/.exec(out);
      if (match) resolve('http://127.0.0.1:' + match[1]);
    });
    child.stderr.on('data', chunk => { out += chunk; });
    child.once('exit', code => reject(Error('工作台退出 ' + code + ' ' + out)));
    child.once('error', reject);
  });
  return { child, ready };
}

function expectedGrid(kind, row, column) {
  const cases = {
    'balance-sheet': {
      cash: [125_000_000, 500_000], 'fixed-assets-cost': [15_625_000, 125_000],
      'fixed-assets-net': [15_625_000, 125_000], 'total-assets': [140_625_000, 625_000],
      'short-term-loans': [46_875_000, 125_000], 'total-liabilities': [46_875_000, 125_000],
      'unclosed-profit': [93_750_000, 250_000], 'undistributed-profit': [93_750_000, 250_000],
      'total-equity': [93_750_000, 250_000], 'total-liabilities-and-equity': [140_625_000, 375_000],
    },
    'income-statement': {
      'operating-revenue': [125_000_000, 125_000], 'administrative-expense': [31_250_000, 125_000],
      'operating-profit': [93_750_000, 250_000], 'total-profit': [93_750_000, 250_000], 'net-profit': [93_750_000, 250_000],
    },
    'cash-flow-statement': {
      'operating:5001': [125_000_000, 125_000], 'operating:5602': [-31_250_000, 125_000],
      'investing:1601': [-15_625_000, 125_000], 'financing:2001': [46_875_000, 125_000],
      'subtotal:operating': [93_750_000, 250_000], 'subtotal:investing': [-15_625_000, 125_000],
      'subtotal:financing': [46_875_000, 125_000], net_increase: [125_000_000, 500_000],
      'cash:end': [125_000_000, 500_000], 'cash:change': [125_000_000, 500_000],
      'indirect:净利润': [93_750_000, 250_000], 'indirect:经营活动产生的现金流量净额': [93_750_000, 250_000],
    },
  };
  const [cents, count] = column === 'opening' ? [0, 0] : cases[kind][row] ?? [0, 0];
  return { amount: cash(cents), count };
}

async function timed(group, id, args, fn) {
  const start = performance.now();
  let elapsedMs, response, error;
  try {
    response = await fn();
    elapsedMs = response?.browserMs ?? performance.now() - start;
  } catch (e) {
    elapsedMs = performance.now() - start;
    error = { code: e.code ?? e.name, message: e.message, expected: e.expected, actual: e.actual };
  }
  const sample = { id, args, elapsedMs, correct: !error, within2s: !error && elapsedMs <= 2000, error: error ?? null, observed: response ?? null };
  evidence(group, sample);
  return sample;
}

function killStarted(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise(resolve => { child.once('exit', resolve); child.kill(); });
}
let server, page, mcp;
try {
  const account = createAccountSet({ name: '百万分录合成账套', start_period: period, enterprise: { enterpriseKey: 'TRACE-MILLION' } });
  const accountSetId = account.id;
  server = startWorkbench();
  const base = await server.ready;
  const fixture = insertJournal(accountSetId);
  console.log('已插入合成分录', fixture.entries);
  const route = (endpoint, params) => base + '/api/account-sets/' + accountSetId + '/' + endpoint + '?' + new URLSearchParams(params);
  const request = async (endpoint, params, timeout = 180000) => {
    const response = await fetch(route(endpoint, params), { signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw Error(endpoint + ' ' + response.status + ' ' + await response.text());
    return response.json();
  };
  const grids = [], generated = [];
  for (const kind of ['balance-sheet','income-statement','cash-flow-statement']) {
    const start = performance.now();
    const report = await request('reports/' + kind + '/export-data', { period });
    generated.push({ kind, version: report.traceVersion, elapsedMs: performance.now() - start });
    grids.push(await request('report-trace/grid', { version: report.traceVersion }));
    console.log('已生成', kind, Math.round(generated.at(-1).elapsedMs) + 'ms');
  }
  page = await openTraceBrowser(chromePath, join(root, 'chromium'), base + '/');
  const testServer = fileURLToPath(new URL('../../05-reconstruction/codex/mcp/finance-mcp/server.mjs', import.meta.url));
  mcp = new McpStdioClient(testServer, { cwd: root, timeoutMs: 30000, env: {
    FINANCE_MCP_PROFILE: 'direct', FINANCE_QUERY_DISCOVERY: 'canonical', FINANCE_ROLE: '', FINANCE_DIRECT_ROLE: '',
    FINANCE_BUSINESS_SESSION: '', FINANCE_REQUIRE_BOUND_READS: '0', FINANCE_API_BASE: 'http://127.0.0.1:9',
  } }).start();
  const init = (await mcp.initialize('trace-million-benchmark')).result;
  assert.equal(init.protocolVersion, '2025-06-18');
  await page.evaluate(`(async () => {
    for (let i=0;i<150;i++) {
      if (typeof renderTraceGrid === 'function' && document.querySelector('#voucherList table')) return true;
      await new Promise(r=>setTimeout(r,100));
    }
    throw Error('工作台未就绪');
  })()`);

  async function click(gridIndex, rowIndex, columnIndex) {
    const grid = grids[gridIndex], sheet = grid.sheets[0], row = sheet.rows[rowIndex], column = sheet.columns[columnIndex].key;
    const want = expectedGrid(sheet.kind, row.id, column);
    const observed = await page.evaluate(`(async () => {
      document.querySelectorAll('dialog[open]').forEach(d=>d.close());
      renderTraceGrid(${accountSetId}, ${JSON.stringify(grid)}, ${JSON.stringify(sheet.kind)});
      const start=performance.now();
      document.querySelector('[data-trace-row="${rowIndex}"][data-trace-column="${columnIndex}"]').click();
      for (let i=0;i<500;i++) {
        const dialog=document.querySelector('dialog[open].trace-dialog');
        const coverage=dialog?.querySelector('[data-trace-coverage]');
        const total=coverage?.textContent.match(/^整格共 (\\d+) 条/);
        if (total) {
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
          return { browserMs:performance.now()-start, key:dialog.querySelector('h3').textContent,
            amounts:[...dialog.querySelectorAll('.trace-summary dd')].slice(3,7).map(d=>d.textContent),
            page:dialog.querySelectorAll('[data-trace-items] tbody tr').length,
            count:Number(total[1]), location:dialog.querySelector('[data-trace-source]')?.textContent };
        }
        await new Promise(r=>setTimeout(r,20));
      }
      throw Error('未显示追溯首屏');
    })()`);
    assert.deepEqual(observed.amounts, [want.amount, want.amount, '0.00', '相符']);
    assert.equal(observed.count, want.count);
    assert.equal(observed.page, Math.min(25, want.count));
    if (want.count) assert.match(observed.location, /\/transactions\/\d+\/amount/);
    return observed;
  }
  async function queryField(voucherId, lineNo, field) {
    const result = await mcp.call('finance_report_trace', { action: 'voucher_field', accountSetId, voucherId, lineNo, field });
    assert.equal(result.isError, false, result.text);
    const dto = result.data;
    const expectation = field === 'voucher_date' ? date(voucherId) : cash(shapes[voucherId % 4][2]);
    assert.equal(dto.value, expectation);
    assert.equal(dto.entryId, voucherId * 2 + lineNo - 2);
    assert.equal(dto.status, 'reviewable');
    assert.equal(dto.sources[0].location, '/transactions/' + ((voucherId - 1) % chunkSize) + '/' + (field === 'voucher_date' ? 'date' : 'amount'));
    assert.match(dto.sources[0].sha256, /^[a-f0-9]{64}$/);
    return { value: dto.value, entryId: dto.entryId, status: dto.status, source: dto.sources[0] };
  }

  for (let i=0;i<3;i++) {
    await click(i, 0, grids[i].sheets[0].columns.length - 1);
    await queryField(i + 1, 1, 'amount');
  }
  const changes = db.prepare('PRAGMA data_version').get().data_version;
  const reports = [], fields = [];
  for (let i = 1; i <= 100; i++) {
    const gridIndex = random(grids.length), sheet = grids[gridIndex].sheets[0];
    const rowIndex = random(sheet.rows.length), columnIndex = random(sheet.columns.length);
    const args = { kind: sheet.kind, version: grids[gridIndex].version, row: sheet.rows[rowIndex].id, column: sheet.columns[columnIndex].key };
    reports.push(await timed('report-click', i, args, () => click(gridIndex, rowIndex, columnIndex)));
  }
  for (let i = 1; i <= 100; i++) {
    const voucherId = random(voucherCount) + 1, lineNo = random(2) + 1, field = random(3) === 0 ? 'voucher_date' : 'amount';
    fields.push(await timed('voucher-field', i, { voucherId, lineNo, field }, () => queryField(voucherId, lineNo, field)));
  }
  const original = await queryField(321_876, 1, 'amount');
  await timed('additional', 1, { action: '打开原件' }, async () => {
    const result = original;
    const response = await fetch(route('report-trace/original', { originalId: result.source.originalId, open: '1' }));
    assert.equal(response.status, 200);
    const contents = await response.arrayBuffer();
    assert.equal(hash(Buffer.from(contents)), result.source.sha256);
    return { bytes: contents.byteLength };
  });
  await timed('additional', 2, { action: 'Agent 复算期末货币资金' }, async () => {
    const result = await mcp.call('finance_report_trace', { accountSetId, action: 'cell', kind: 'balance-sheet',
      version: grids[0].version, period, row: 'cash', column: 'closing', depth: 'recalculate', limit: 1 });
    assert.equal(result.isError, false, result.text);
    assert.equal(result.data.calculation.recalculated, '1250000.00');
    assert.equal(result.data.calculation.difference, '0.00');
    return { result: result.data.calculation };
  });
  assert.equal(db.prepare('PRAGMA data_version').get().data_version, changes, '查询期间其他进程未写入账簿');
  const summaryOf = samples => {
    const sorted = samples.map(sample => sample.elapsedMs).sort((a,b) => a-b);
    return { samples: samples.length, correct: samples.filter(sample => sample.correct).length,
      under2sCorrect: samples.filter(sample => sample.within2s).length,
      p50Ms: sorted[49], p95Ms: sorted[94], maxMs: sorted.at(-1) };
  };
  const summary = {
    machine: { platform: platform(), release: release(), cpu: cpus()[0].model, cores: availableParallelism(),
      memoryBytes: totalmem(), node: process.version, sqlite: db.prepare('SELECT sqlite_version() version').get().version,
      browser: page.version, sqlitePageSize: db.prepare('PRAGMA page_size').get().page_size,
      sqliteCacheSize: db.prepare('PRAGMA cache_size').get().cache_size, databaseVolume: resolve(data).slice(0, 2),
      protocol: init?.protocolVersion ?? null },
    cache: '同一工作台、Chromium 及 MCP 持续运行，各组先执行三次预热，OS 文件缓存未清理。Chromium 从模拟点击到追溯弹窗完成 DOM 更新并经过两帧；MCP 从 stdio 发出到收到并校验回执。',
    testedCommit: (() => { try { return execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(); } catch { return null; } })(),
    fixture, generated, seed, reportClick: summaryOf(reports), voucherField: summaryOf(fields),
  };
  writeFileSync(join(output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
  if (summary.reportClick.under2sCorrect < 95 || summary.voucherField.under2sCorrect < 95) process.exitCode = 1;
} catch (error) {
  evidence('errors', { message: error.message, stack: error.stack });
  throw error;
} finally {
  await mcp?.close();
  await page?.close();
  await killStarted(server?.child);
  db.close();
  const temp = resolve(tmpdir()), part = relative(temp, root);
  if (!part.startsWith('report-trace-million-') || dirname(root) !== temp) throw Error('临时账库路径不一致');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}