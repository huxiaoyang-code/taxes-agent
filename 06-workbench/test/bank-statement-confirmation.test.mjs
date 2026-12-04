import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ExcelJS from 'exceljs';

const workbench = fileURLToPath(new URL('../', import.meta.url));
const cli = join(workbench, 'scripts', 'bank-reconcile.mjs');
const terminal = join(workbench, 'test', 'helpers', 'bank-statement-terminal.py');
const python = process.env.FINANCE_PYTHON_PATH || (process.platform === 'win32' ? 'python' : 'python3');
const digits = '004431992123';
const formatted = '００４４-３１９９-２１２３';
const wrongNumber = '002211894412';
const accountPrompt = '输入完整本方账号';
const unitPrompt = '输入人民币元';
const confirmPrompt = '输入 IMPORT';

function run(program, args, expected, options = {}) {
  const result = spawnSync(program, args, {cwd:workbench, encoding:'utf8', windowsHide:true, timeout:30000,
    env:{...process.env, NODE_NO_WARNINGS:'1'}, ...options});
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stdout + result.stderr);
  return result.stdout + result.stderr;
}

function state(dbPath) {
  const db = new DatabaseSync(dbPath, {readOnly:true});
  try {
    return Object.fromEntries(['bank_transactions','bank_batches','bank_audit_events','audit_operations','vouchers']
      .map(table => [table, db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n]));
  } finally { db.close(); }
}

test('原件补核只在本机逐项办理，确认后复核原件和登记，完整账号不回显', {timeout:240000}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bank-confirmation-'));
  const dbPath = join(dir, 'workbench.db');
  const original = join(dir, '明细-' + digits + '.xlsx');
  try {
    run(process.execPath, [cli,'init-db','--db',dbPath], 0);
    const previousDir = process.env.WORKBENCH_DATA_DIR;
    process.env.WORKBENCH_DATA_DIR = dir;
    let accountSet;
    try {
      const {createAccountSet} = await import('../server/accounting.mjs');
      accountSet = createAccountSet({enterprise:{enterpriseKey:'SYNTHETIC-STATEMENT-TERMINAL'},name:'合成终端补核',start_period:'2026-01'});
    } finally {
      (await import('../server/db.mjs')).db.close();
      if (previousDir === undefined) delete process.env.WORKBENCH_DATA_DIR;
      else process.env.WORKBENCH_DATA_DIR = previousDir;
    }
    // 来源 ID 和银行账户 ID 均可能直接使用登记全号；范围比较仍须命中原始记录。
    const scope = ['--db',dbPath,'--account-set',String(accountSet.id),'--bank-account',digits,'--source',digits];
    run(process.execPath, [cli,'account-register',...scope,'--gl-code','1002','--number',digits], 0);
    const book = new ExcelJS.Workbook();
    book.addWorksheet('明细').addRows([['日期','收入','支出','流水号'],['2026-01-03',12.84,null,'S-01']]);
    await book.xlsx.writeFile(original);
    const args = [...scope,'--period','2026-01','--statement',original];
    const before = state(dbPath);
    const preview = run(process.execPath, [cli,'import-preview',...args,'--format','text'], 3);
    assert.match(preview, /原件数值 12\.84（单位待核）/u);
    assert.match(preview, /待补核 1 笔/u);
    assert.match(preview, /\*\*\*\*2123/u);
    assert.ok(!preview.includes(digits));
    assert.ok(!preview.includes('拟新增'));
    const piped = run(process.execPath, [cli,'import',...args], 3, {input:digits + '\n人民币元\nIMPORT\n'});
    assert.match(piped, /statement_confirmation_required/u);
    assert.ok(!piped.includes(digits));
    const exchange = (answers, expected, nodeOptions = []) => {
      const result = run(python, [terminal,JSON.stringify(answers),process.execPath,...nodeOptions,cli,'import',...args], expected);
      for (const raw of [digits, formatted, wrongNumber]) assert.ok(!result.includes(raw), '完整本方账号进入了终端记录');
      return result;
    };
    const rejected = exchange([[accountPrompt,wrongNumber]], 3);
    assert.match(rejected, /statement_bank_account_mismatch/u);
    assert.ok(!rejected.includes(unitPrompt));
    assert.ok(!rejected.includes(confirmPrompt));
    assert.match(exchange([[accountPrompt,'']], 3), /statement_cancelled/u);
    assert.match(exchange([[accountPrompt,'****2123']], 3), /statement_bank_account_unverified/u);
    const checkedAccount = [[accountPrompt,formatted]];
    const unsupported = exchange([...checkedAccount, [unitPrompt,'万元']], 3);
    assert.match(unsupported, /statement_currency_or_unit_unsupported/u);
    assert.ok(!unsupported.includes(confirmPrompt));
    const checked = [...checkedAccount, [unitPrompt,'人民币元']];
    const cancelled = exchange([...checked, [confirmPrompt,'NO']], 3);
    assert.match(cancelled, /statement_cancelled/u);
    assert.match(cancelled, /12\.84 元/u);
    assert.equal(cancelled.split(accountPrompt).length, 2);
    assert.equal(cancelled.split(confirmPrompt).length, 2);
    assert.deepEqual(state(dbPath), before);

    // 在终端已经展示最终预览、人按下 IMPORT 之前，模拟另一连接改登记，或本机改原件。
    const hook = join(dir, 'change-at-confirmation.mjs');
    writeFileSync(hook, `import {appendFileSync} from 'node:fs';
      import {DatabaseSync} from 'node:sqlite';
      const write = process.stderr.write.bind(process.stderr);
      process.stderr.write = (chunk, ...args) => {
        if (String(chunk).includes('输入 IMPORT')) {
          if (process.env.STATEMENT_CONFIRMATION_CHANGE === 'original') appendFileSync(${JSON.stringify(original)}, 'changed');
          else {
            const db = new DatabaseSync(${JSON.stringify(dbPath)});
            try { db.prepare('UPDATE bank_accounts SET bank_account_no=? WHERE bank_account_id=?').run('${wrongNumber}','${digits}'); }
            finally { db.close(); }
          }
        }
        return write(chunk, ...args);
      };\n`, 'utf8');
    const confirm = [...checked, [confirmPrompt,'IMPORT']];
    const change = ['--import',pathToFileURL(hook).href];
    const previousChange = process.env.STATEMENT_CONFIRMATION_CHANGE;
    try {
      process.env.STATEMENT_CONFIRMATION_CHANGE = 'original';
      assert.match(exchange(confirm, 3, change), /statement_file_changed/u);
      await book.xlsx.writeFile(original);
      process.env.STATEMENT_CONFIRMATION_CHANGE = 'registration';
      assert.match(exchange(confirm, 3, change), /bank_statement_confirmation_changed/u);
    } finally {
      if (previousChange === undefined) delete process.env.STATEMENT_CONFIRMATION_CHANGE;
      else process.env.STATEMENT_CONFIRMATION_CHANGE = previousChange;
    }
    assert.deepEqual(state(dbPath), before);
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare('UPDATE bank_accounts SET bank_account_no=? WHERE bank_account_id=?').run(digits,digits);
      const completed = exchange(confirm, 0);
      assert.match(completed, /"importedRows": 1/u);
      const {source} = db.prepare("SELECT json_extract(result_json,'$.statement') AS source FROM bank_batches").get();
      const evidence = JSON.parse(source);
      assert.deepEqual(evidence.operatorChecks, {bankAccountDigest:createHash('sha256').update(digits).digest('hex'),yuanUnit:'CNY'});
      assert.ok(!source.includes(digits));
      assert.deepEqual(db.prepare('SELECT amount_cents FROM bank_transactions').all().map(row=>row.amount_cents),[1284]);
    } finally { db.close(); }
  } finally {
    if (dirname(resolve(dir)) === resolve(tmpdir()) && basename(dir).startsWith('bank-confirmation-')) {
      rmSync(dir, {recursive:true, force:true, maxRetries:3});
    }
  }
});
