import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const workbench = fileURLToPath(new URL('../', import.meta.url));
const january = '2026-01';
const february = '2026-02';
const companies = [
  { enterpriseKey: 'REPORT-VERSION-A', enterpriseName: '合成甲公司' },
  { enterpriseKey: 'REPORT-VERSION-B', enterpriseName: '合成乙公司' },
];
const reports = ['trial-balance', 'balance-sheet'].map(kind => ({ kind, formats: ['csv'] }));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function run(root, args) {
  const result = spawnSync(process.execPath, args, {
    cwd: workbench, encoding: 'utf8', timeout: 90_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, WORKBENCH_DATA_DIR: join(root, 'data'), FINANCE_SOURCE_ROOT: join(root, 'originals') },
  });
  if (result.error) throw result.error;
  assert.ok(Number.isInteger(result.status), `子进程退出异常 ${result.signal}`);
  return result;
}

function fixtureCode(root, code) {
  const result = run(root, ['--input-type=module', '-e', code]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
}

function seed(root) {
  return fixtureCode(root, `
    import * as storage from './server/local-batch-storage.mjs';
    const dir = process.env.WORKBENCH_DATA_DIR;
    const receipt = storage.claimFreshDataDir(dir);
    try {
      const { database } = await import('./server/local-batch-runner.mjs');
      try {
        storage.ensureBatchSchema(database, { receipt });
        const A = await import('./server/accounting.mjs');
        const ids = ${JSON.stringify(companies)}.map(({ enterpriseKey, enterpriseName }) => {
          const { id } = A.createAccountSet({ enterprise: { enterpriseKey }, name: enterpriseName, start_period: '2026-01' });
          A.setOpeningBalances(id, [{ code: '1002', debit: 1000 }, { code: '3001', credit: 1000 }]);
          A.ensurePeriod(id, '2026-02');
          return id;
        });
        console.log(JSON.stringify(ids));
      } finally { database.close(); }
    } finally { storage.releaseFreshClaim(receipt); }
  `);
}

function post(root, setId, amount) {
  const voucher = fixtureCode(root, `
    import { db } from './server/db.mjs';
    import { createVoucher } from './server/accounting.mjs';
    import { syntheticVoucherEvidence } from './test/helpers/synthetic-posting-evidence.mjs';
    try {
      const payload = { period: '2026-01', voucher_date: '2026-01-15', summary: '合成销售', status: 'posted',
        entries: [{ code: '1002', debit: ${amount}, credit: 0 }, { code: '5001', debit: 0, credit: ${amount} }] };
      const voucher = createVoucher(${setId}, syntheticVoucherEvidence(payload, process.env.FINANCE_SOURCE_ROOT));
      console.log(JSON.stringify({ id: voucher.id, status: voucher.status }));
    } finally { db.close(); }
  `);
  assert.equal(voucher.status, 'posted');
}

function cli(root, command, args, exit = 0) {
  const result = run(root, ['scripts/local-batch.mjs', command, '--data-dir', join(root, 'data'), ...args]);
  assert.equal(result.status, exit, [command, result.stdout, result.stderr].join('\n'));
  return JSON.parse(result.stdout.trim());
}

function item(setId, index, periods) {
  return {
    itemKey: `item-${index}`, accountSetId: setId, source: { system: 'local-export', ...companies[index] },
    periods: periods.map(period => ({ period, reports })),
  };
}

function start(root, jobKey, items, exit = 0) {
  const path = join(root, jobKey + '.json');
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, jobKey, concurrency: 1, items }));
  const result = cli(root, 'start', ['--manifest', path, '--output-dir', join(root, 'reports')], exit);
  if (exit === 0) assert.equal(result.status, 'succeeded');
  return result;
}

function scopeArgs(setId, period) {
  return ['--account-set-id', String(setId), '--period', period];
}

function current(root, setId, period) {
  const result = cli(root, 'reports-current', scopeArgs(setId, period));
  assert.equal(result.accountSetId, setId);
  assert.equal(result.period, period);
  return result.current;
}

function rollback(root, setId, period, jobKey, exit = 0) {
  return cli(root, 'reports-rollback', [...scopeArgs(setId, period), '--job-key', jobKey], exit);
}

function filesFromStatus(root, status, setId, period) {
  const artifacts = status.items.find(i => i.accountSetId === setId).artifacts.filter(f => f.period === period);
  assert.equal(artifacts.length, reports.length);
  return artifacts.map(f => {
    assert.equal(f.status, 'published');
    const path = resolve(root, 'reports', f.relativePath);
    const bytes = readFileSync(path);
    assert.equal(f.bytes, bytes.length);
    assert.equal(f.bytesHash, sha256(bytes));
    return { path, relativePath: f.relativePath, bytes: bytes.length, bytesHash: sha256(bytes) };
  }).sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

function assertFiles(version, jobKey, files) {
  assert.equal(version.jobKey, jobKey);
  const actual = version.files.map(({path, relativePath, bytes, bytesHash}) => ({path: resolve(path), relativePath, bytes, bytesHash}))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  assert.deepEqual(actual, files);
  for (const f of files) assert.equal(sha256(readFileSync(f.path)), f.bytesHash);
}

function readLedger(root) {
  const db = new DatabaseSync(join(root, 'data', 'workbench.db'), { readOnly: true });
  try {
    const rows = (table, order) => db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all();
    return {
      business: {
        vouchers: rows('vouchers', 'id'), entries: rows('voucher_entries', 'id'),
        openings: rows('opening_balances', 'account_set_id,code'), periods: rows('periods', 'account_set_id,period'),
      },
      audits: rows('audit_events', 'seq'),
    };
  } finally { db.close(); }
}

test('整套报表按账套和月份回退，已入账凭证与历史原件保留', async t => {
  const root = mkdtempSync(join(tmpdir(), 'batch-report-versions-'));
  t.after(() => {
    if (process.env.WORKBENCH_TEST_KEEP_FIXTURES === '1') t.diagnostic(`合成账库和报表：${root}`);
    else rmSync(root, { recursive: true, force: true });
  });
  const [a, b] = seed(root);
  assert.equal(current(root, a, january), null);
  post(root, a, 125);
  const firstJob = 'reports-v1', secondJob = 'reports-v2';
  start(root, firstJob, [item(a, 0, [january, february]), item(b, 1, [january])]);
  const status = (jobKey, exit = 0) => cli(root, 'status', ['--job-key', jobKey], exit);
  const oldStatus = status(firstJob);
  const earlier = filesFromStatus(root, oldStatus, a, january);
  const otherMonth = filesFromStatus(root, oldStatus, a, february);
  const otherCompany = filesFromStatus(root, oldStatus, b, january);
  assertFiles(current(root, a, january), firstJob, earlier);
  post(root, a, 70);
  start(root, secondJob, [item(a, 0, [january])]);
  const later = filesFromStatus(root, status(secondJob), a, january);
  assertFiles(current(root, a, january), secondJob, later);
  // 07faeff 的同一入口和合成业务资料实际生成的资产负债表、科目余额表 SHA-256。
  assert.deepEqual(earlier.map(f => f.bytesHash), [
    '1bc721e74c7a10f8947526f1f30b2d8410feffd545cbdab0a5e30a15c8ea7658',
    'e20c25ff71a070581517d5bc8faa8f23e057fb43910eeeae042fd070c963d196',
  ]);
  assert.deepEqual(later.map(f => f.bytesHash), [
    'e153f8bbf2ee17150325465eb0117c4747996d166bd97ee84d6529e9d115fb69',
    'b0b91c43467b2ecabf26b4634211b3b09fa4f10dbd4b54a8b78199b07b575d45',
  ]);

  await t.test('部分生成的下一版保留上一整套，错账套、错月、过期版本均拒绝', () => {
    const incompleteJob = 'reports-partial';
    const existing = join(root, 'reports', incompleteJob, 'item-0', january, 'balance-sheet-2026-01.csv');
    mkdirSync(dirname(existing), { recursive: true });
    writeFileSync(existing, '已存在的冲突文件');
    start(root, incompleteJob, [item(a, 0, [january])], 1);
    const [partial] = status(incompleteJob, 1).items;
    assert.equal(partial.stages.find(s => s.stageKey === 'report:trial-balance:csv').status, 'succeeded');
    assert.equal(partial.stages.find(s => s.stageKey === 'report:balance-sheet:csv').errorCode, 'output_conflict');
    assert.equal(readFileSync(existing, 'utf8'), '已存在的冲突文件');
    for (const [id, period, jobKey] of [[a, january, incompleteJob], [a, january, firstJob], [b, january, secondJob], [a, february, secondJob]]) {
      assert.equal(rollback(root, id, period, jobKey, 2).error.code, 'report_set_not_current');
    }
    assertFiles(current(root, a, january), secondJob, later);
    assertFiles(current(root, b, january), firstJob, otherCompany);
    assertFiles(current(root, a, february), firstJob, otherMonth);
  });

  await t.test('新增已入账凭证后复核并重试旧报表，原件和账簿保留', () => {
    const before = readLedger(root).business;
    const resumed = cli(root, 'resume', ['--job-key', firstJob], 1);
    assert.equal(resumed.status, 'needs_review');
    const stages = status(firstJob, 1).items.find(i => i.accountSetId === a).stages.filter(s => s.period === january);
    assert.equal(stages.length, earlier.length);
    assert.ok(stages.every(s => s.status === 'needs_review' && s.errorCode === 'evidence_changed'));
    const retried = cli(root, 'retry', ['--job-key', firstJob]);
    const reopened = retried.reopened.filter(s => s.itemKey === 'item-0' && s.period === january);
    assert.deepEqual(reopened.map(s => s.stageKey).sort(), stages.map(s => s.stageKey).sort());
    const rerun = cli(root, 'resume', ['--job-key', firstJob], 1);
    assert.equal(rerun.status, 'needs_review');
    assert.deepEqual(filesFromStatus(root, status(firstJob, 1), a, january), earlier);
    assertFiles(current(root, a, january), secondJob, later);
    for (const file of earlier) assert.equal(sha256(readFileSync(file.path)), file.bytesHash);
    assert.deepEqual(readLedger(root).business, before);
  });

  await t.test('当前或待复核的历史版有一个文件损坏，拒绝整套回退', () => {
    for (const damaged of [earlier[0], later[1]]) {
      const original = readFileSync(damaged.path);
      const changed = Buffer.from(original);
      changed[0] ^= 1;
      try {
        writeFileSync(damaged.path, changed);
        assert.equal(rollback(root, a, january, secondJob, 2).error.code, 'report_set_archive_invalid');
      } finally { writeFileSync(damaged.path, original); }
      assertFiles(current(root, a, january), secondJob, later);
    }
    const output = join(root, 'reports'), saved = join(root, 'saved-reports');
    renameSync(output, saved);
    try {
      assert.equal(rollback(root, a, january, secondJob, 2).error.code, 'report_set_archive_invalid');
      writeFileSync(output, '合成测试文件', { flag: 'wx' });
      assert.equal(cli(root, 'reports-current', scopeArgs(a, january), 2).error.code, 'report_set_archive_invalid');
      assert.equal(rollback(root, a, january, secondJob, 2).error.code, 'report_set_archive_invalid');
    } finally {
      rmSync(output, { force: true });
      renameSync(saved, output);
    }
    assertFiles(current(root, a, january), secondJob, later);
  });

  await t.test('撤回新版恢复已经复核的历史原件，幂等重放与再出表保留账簿', () => {
    const before = readLedger(root);
    assert.equal(before.business.vouchers.filter(v => v.status === 'posted').length, 2);
    assert.equal(before.business.entries.length, 4);
    assert.equal(before.business.openings.length, 4);
    assert.ok(before.audits.some(e => e.action === 'batch.stage'));
    const undo = rollback(root, a, january, secondJob);
    assert.equal(undo.rolledBack, true);
    assertFiles(undo.current, firstJob, earlier);
    assertFiles(current(root, a, january), firstJob, earlier);
    const after = readLedger(root);
    const again = rollback(root, a, january, secondJob);
    assert.deepEqual([again.rolledBack, again.alreadyRolledBack], [false, true]);
    assertFiles(again.current, firstJob, earlier);
    assert.deepEqual(readLedger(root), after, '重复回退不重复写入凭证或撤回审计');

    const thirdJob = 'reports-v3';
    start(root, thirdJob, [item(a, 0, [january])]);
    const latest = filesFromStatus(root, status(thirdJob), a, january);
    assertFiles(current(root, a, january), thirdJob, latest);
    const afterThird = readLedger(root);
    const oldRequest = rollback(root, a, january, secondJob);
    assert.deepEqual([oldRequest.rolledBack, oldRequest.alreadyRolledBack], [false, true]);
    assertFiles(oldRequest.current, thirdJob, latest);
    assertFiles(current(root, a, january), thirdJob, latest);
    assert.deepEqual(readLedger(root), afterThird);
    assertFiles(rollback(root, a, january, thirdJob).current, firstJob, earlier);
    assertFiles(current(root, a, january), firstJob, earlier);
    assert.equal(rollback(root, a, january, firstJob).current, null);
    assert.equal(current(root, a, january), null);
    const emptyReplay = rollback(root, a, january, firstJob);
    assert.equal(emptyReplay.alreadyRolledBack, true);
    assert.equal(emptyReplay.current, null);
    assertFiles(current(root, b, january), firstJob, otherCompany);
    assertFiles(current(root, a, february), firstJob, otherMonth);
    for (const f of [...earlier, ...later, ...latest]) assert.equal(sha256(readFileSync(f.path)), f.bytesHash);
    const final = readLedger(root);
    assert.deepEqual(final.business, before.business);
    assert.deepEqual(final.audits.slice(0, before.audits.length), before.audits);
    assert.deepEqual(final.audits.slice(0, afterThird.audits.length), afterThird.audits);
    const withdrawals = final.audits.slice(before.audits.length).filter(e => e.action === 'batch.job' && e.outcome === 'succeeded');
    assert.equal(withdrawals.length, 3);
    assert.ok(withdrawals.every(e => e.account_set_id === a && e.period === january));
  });
});
