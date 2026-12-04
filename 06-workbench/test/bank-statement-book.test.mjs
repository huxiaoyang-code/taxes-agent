import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {backup, DatabaseSync} from 'node:sqlite';
import {withRequestMetadata} from '../server/local-audit-coordinator.mjs';
import {previewStatementBook, importStatementBook} from '../server/bank-statement-book.mjs';
import {statementAccountDigest} from '../server/bank-statement-account.mjs';
import {redactStatementDisplay} from '../server/bank-statement-comparison.mjs';
import {claimFreshDatabase, initializeFreshDatabaseCore, ensureBankSchema} from '../server/bank-storage.mjs';
import {registerBankAccount, importBankBatch, listBatchesView, resolveAmbiguity} from '../server/bank-reconciliation.mjs';

const parent = fileURLToPath(new URL('../../.agent-runs/', import.meta.url));
mkdirSync(parent, {recursive: true});
const directory = mkdtempSync(join(parent, 'bank-statement-book-'));
const file = join(directory, 'workbench.db');
process.env.WORKBENCH_DATA_DIR = directory;
process.env.FINANCE_DATABASE_PATH = file;
let db, setId, otherSet;
const bankAccountId = 'SYN-BANK', sourceId = 'SYN-BANK-EXPORT', period = '2026-01';
const accountNumber = '0012345678900123', otherNumber = '0098765432100999';
const mapping = {columns: {date: 'date', amount: 'amount', direction: 'flow', refId: 'reference'},
  amountMode: 'amount_direction', directionLabels: {inflow: ['in'], outflow: ['out']}, currency: 'CNY'};
const sha = text => createHash('sha256').update(text).digest('hex');
const count = table => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
const act = (operationId, fn) => withRequestMetadata({operationId, actor: 'cli'}, fn);

before(async () => {
  const seed = claimFreshDatabase({dbPath: file});
  ({db} = await initializeFreshDatabaseCore(seed));
  await ensureBankSchema(db, {dbPath: file, receipt: seed});
  const {createAccountSet} = await import('../server/accounting.mjs');
  const makeSet = key => createAccountSet({enterprise: {enterpriseKey: key}, name: key, start_period: period}).id;
  setId = makeSet('SYN-STATEMENT-A');
  otherSet = makeSet('SYN-STATEMENT-B');
  for (const accountSetId of [setId, otherSet]) registerBankAccount(db, {accountSetId, bankAccountId, sourceId,
    glAccountCode: '1002', bankAccountNo: accountSetId === setId ? accountNumber : otherNumber});
});

after(() => {
  db?.close();
  rmSync(directory, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
});

function declaredSource(location = {page: 1, line: 1}) {
  return {accountNumbers: [{digest: sha(accountNumber), location}], unitLocation: location};
}

function item(batchId, lines, source = batchId) {
  return {
    accountSetId: setId, bankAccountId, sourceId, period, batchId, mapping,
    csvText: ['date,amount,flow,reference', ...lines].join('\n'),
    statement: {sha256: sha(source), format: 'pdf', ...declaredSource(),
      locations: lines.map((_, i) => ({page: 1, line: i + 4, bbox: [10, i * 20, 300, i * 20 + 14], unit: 'pt', ocr: false}))},
  };
}

test('只读预检绑定原件、物理账库、企业和批次；缺少确认或更换任一目标不能写入', async () => {
  const request = item('binding', ['2026-01-04,93.27,in,SYN-001']);
  const tables = ['bank_batches', 'bank_transactions', 'bank_audit_events', 'audit_operations'];
  const before = tables.map(count);
  const initial = previewStatementBook(db, request);
  assert.equal(initial.ok, true);
  assert.deepEqual([initial.rows[0].date, initial.rows[0].direction, initial.rows[0].amountCents, initial.rows[0].status], ['2026-01-04', 'inflow', 9327, 'new']);
  assert.deepEqual(initial.rows[0].location, request.statement.locations[0]);
  assert.throws(() => importStatementBook(db, request), {code: 'bank_statement_confirmation_required'});
  const confirmed = {...request, confirmDigest: initial.confirmDigest};
  for (const change of [{batchId: 'binding-other'}, {accountSetId: otherSet}, {period: '2026-02'},
    {csvText: request.csvText.replace('93.27', '93.28')}, {statement: {...request.statement, sha256: sha('other')}},
    {statement: {...request.statement, locations: [{page: 2, line: 4}]}}]) {
    assert.throws(() => importStatementBook(db, {...confirmed, ...change}), {code: 'bank_statement_confirmation_changed'});
  }
  assert.throws(() => previewStatementBook(db, {...request, sourceId: 'OTHER'}), {code: 'bank_statement_source_mismatch'});
  const clone = join(directory, 'copied.db');
  await backup(db, clone);
  const copy = new DatabaseSync(clone);
  try {
    assert.throws(() => importStatementBook(copy, confirmed), {code: 'bank_statement_confirmation_changed'});
    for (const missing of ['import_enterprise_account_sets', 'audit_database_instances']) {
      copy.exec('BEGIN');
      try {
        copy.exec(`ALTER TABLE ${missing} RENAME TO old_${missing}`);
        assert.throws(() => previewStatementBook(copy, request), {code: 'bank_statement_target_unbound'});
      } finally { copy.exec('ROLLBACK'); }
    }
  }
  finally { copy.close(); }
  assert.deepEqual(tables.map(count), before);
});

test('同原件换批次、同一操作重启重放只留一笔，原页和行可从批次读回', () => {
  const request = item('posted', ['2026-01-07,57.31,out,SYN-002']);
  Object.assign(request.statement.locations[0], {ocr: true, verifiedAmounts: [{field: 'amount', observed: '57 31', confirmed: '57.31'}]});
  const confirmDigest = previewStatementBook(db, request).confirmDigest;
  const result = act('statement-book-first', () => importStatementBook(db, {...request, confirmDigest}));
  assert.equal(result.batch.importedRows, 1);
  assert.equal(result.batch.contentSha256, request.statement.sha256);
  assert.deepEqual(result.batch.result.statement.locations, request.statement.locations);
  const after = count('bank_transactions');
  const entry = new URL('../server/bank-statement-book.mjs', import.meta.url).href;
  const coordinator = new URL('../server/local-audit-coordinator.mjs', import.meta.url).href;
  const program = `import {readFileSync} from 'node:fs';import {DatabaseSync} from 'node:sqlite';
    import {importStatementBook} from ${JSON.stringify(entry)}; import {withRequestMetadata} from ${JSON.stringify(coordinator)};
    const db = new DatabaseSync(process.argv[1]);db.exec('PRAGMA foreign_keys=ON');
    try { console.log(JSON.stringify(withRequestMetadata({operationId:'statement-book-first',actor:'cli'}, () => importStatementBook(db, JSON.parse(readFileSync(0,'utf8')))))); } finally {db.close();}`;
  const cold = spawnSync(process.execPath, ['--input-type=module', '-e', program, file], {encoding: 'utf8', input: JSON.stringify({...request, confirmDigest})});
  assert.equal(cold.status, 0, cold.stderr);
  assert.deepEqual(JSON.parse(cold.stdout), result);
  const next = {...request, batchId: 'replay-file'};
  const preview = previewStatementBook(db, next);
  assert.equal(preview.rows[0].status, 'duplicate');
  const replay = importStatementBook(db, {...next, confirmDigest: preview.confirmDigest});
  assert.equal(replay.replayKind, 'same-file-new-batch');
  assert.equal(replay.batch.importedRows, 0);
  assert.equal(count('bank_transactions'), after);
  const history = listBatchesView(db, request).find(batch => batch.batchId === 'replay-file');
  assert.deepEqual(history.result.statement.locations, request.statement.locations);
});

test('原件列出本方账号时只核对本账套登记，错号、缺少登记和确认后变更均不写账', () => {
  const match = statementAccountDigest('００１２ ３４５６－７８９０ ０１２３');
  assert.equal(match, sha(accountNumber));
  assert.notEqual(statementAccountDigest(accountNumber.slice(1)), match);
  for (const invalid of [null, 123456789, '', '0123', '前4后4', '0012****0123', '1.234E+18']) {
    assert.equal(statementAccountDigest(invalid), null);
  }
  const request = item('account-proof', ['2026-01-24,16.73,in,SYN-ACCOUNT']);
  const header = {page: 1, line: 1};
  const second = {page: 2, line: 1};
  const own = {digest: match, location: header};
  const foreign = {digest: sha(otherNumber), location: second};
  const writeCounts = () => ['bank_batches', 'bank_transactions', 'bank_audit_events', 'audit_operations'].map(count);
  const before = writeCounts();
  const original = previewStatementBook(db, request);
  assert.equal(original.ok, true);
  request.statement.accountNumbers = [own, foreign];
  const mixed = previewStatementBook(db, request);
  assert.deepEqual([mixed.ok, mixed.confirmDigest, mixed.rows[0].status], [false, null, 'conflict']);
  assert.deepEqual(mixed.errors, [{code: 'statement_bank_account_mismatch', location: second}]);
  assert.throws(() => importStatementBook(db, {...request, confirmDigest: original.confirmDigest}), {code: 'bank_statement_confirmation_changed'});
  assert.deepEqual(writeCounts(), before);
  request.statement.accountNumbers = [own];
  const accepted = previewStatementBook(db, request);
  assert.equal(accepted.ok, true);
  const op = () => act('account-proof-confirmed', () => importStatementBook(db, {...request, confirmDigest: accepted.confirmDigest}));
  const change = db.prepare('UPDATE bank_accounts SET bank_account_no=? WHERE account_set_id=? AND bank_account_id=?');
  try {
    for (const saved of ['', '****0123', otherNumber]) {
      change.run(saved, setId, bankAccountId);
      const seen = previewStatementBook(db, request);
      assert.deepEqual([seen.ok, seen.confirmDigest], [false, null]);
      assert.deepEqual(seen.errors, [{code: saved === otherNumber ? 'statement_bank_account_mismatch' : 'statement_bank_account_unverified', location: header}]);
      assert.throws(op, {code: 'bank_statement_confirmation_changed'});
    }
    assert.deepEqual(writeCounts(), before);
    change.run(accountNumber, setId, bankAccountId);
    const receipt = op();
    assert.equal(receipt.batch.importedRows, 1);
    assert.deepEqual(receipt.batch.result.statement.accountNumbers, [own]);
    assert.equal(JSON.stringify(receipt).includes(accountNumber), false);
    const posted = writeCounts();
    change.run(otherNumber, setId, bankAccountId);
    assert.throws(op, {code: 'bank_statement_confirmation_changed'});
    assert.deepEqual(writeCounts(), posted);
    change.run(accountNumber, setId, bankAccountId);
    assert.deepEqual(op(), receipt);
    assert.deepEqual(writeCounts(), posted);
  } finally { change.run(accountNumber, setId, bankAccountId); }
});

test('原件金额核验记录限制字段、长度和小数位，变更已核对金额须重新确认', () => {
  const request = item('observed-amount', ['2026-01-07,93.27,in,SYN-OCR']);
  const place = request.statement.locations[0];
  place.ocr = true;
  const entry = {field: 'amount', observed: '9327', confirmed: '93.27'};
  place.verifiedAmounts = [entry];
  const seen = previewStatementBook(db, request);
  assert.deepEqual(seen.rows[0].location.verifiedAmounts, [entry]);
  place.verifiedAmounts = [{...entry, observed: '93.'}];
  assert.deepEqual(previewStatementBook(db, request).rows[0].location.verifiedAmounts, place.verifiedAmounts);
  place.verifiedAmounts = [{...entry, observed: '93270'}];
  assert.throws(() => importStatementBook(db, {...request, confirmDigest: seen.confirmDigest}), {code: 'bank_statement_confirmation_changed'});
  for (const entries of [null, [entry, entry], Array(5).fill(entry), [{...entry, field: 'summary'}],
    [{...entry, observed: '9x327'}], [{...entry, observed: '9'.repeat(33)}], [{...entry, confirmed: '93.2'}],
    [{...entry, confirmed: '3'.repeat(30) + '.00'}]]) {
    place.verifiedAmounts = entries;
    assert.throws(() => previewStatementBook(db, request), {code: 'bank_statement_location_invalid'});
  }
});

test('缺账号或元单位只预览原件行；本机补核绑定登记、来源方式和批次，确认可安全重试', () => {
  const request = item('operator-proof', ['2026-01-25,17.36,out,SYN-OPERATOR']);
  const evidence = {...request.statement};
  delete request.statement.accountNumbers;
  delete request.statement.unitLocation;
  const checked = {bankAccountDigest: sha(accountNumber), yuanUnit: 'CNY'};
  const verify = operatorChecks => previewStatementBook(db, {...request, operatorChecks});
  const writes = () => ['bank_batches', 'bank_transactions', 'bank_audit_events', 'audit_operations'].map(count);
  const before = writes();
  for (const [supplied, required] of [
    [{}, ['bankAccount', 'yuanUnit']], [{bankAccountDigest: checked.bankAccountDigest}, ['yuanUnit']],
    [{yuanUnit: 'CNY'}, ['bankAccount']],
  ]) {
    const pending = verify(supplied);
    assert.deepEqual([pending.ok, pending.errors, pending.confirmDigest, pending.requiredChecks], [false, [], null, required]);
    assert.deepEqual([pending.rows[0].amountCents, pending.rows[0].status, pending.rows[0].candidateIds], [1736, 'unverified', undefined]);
    assert.equal(pending.counts.unverified, 1);
  }
  for (const [supplied, code] of [
    [{...checked, bankAccountDigest: sha(otherNumber)}, 'statement_bank_account_mismatch'],
    [{...checked, bankAccountDigest: accountNumber}, 'statement_operator_checks_invalid'],
    [{...checked, bankAccountNo: accountNumber}, 'statement_operator_checks_invalid'],
    [{...checked, yuanUnit: 'USD'}, 'statement_currency_or_unit_unsupported'],
    [null, 'statement_operator_checks_invalid'],
  ]) {
    const invalid = verify(supplied);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.errors[0].code, code);
    assert.equal(invalid.requiredChecks, undefined);
    assert.equal(invalid.confirmDigest, null);
    assert.equal(JSON.stringify(invalid).includes(accountNumber), false);
  }
  const ready = verify(checked);
  assert.equal(ready.ok, true);
  assert.equal(ready.requiredChecks, undefined);
  assert.equal(ready.rows[0].status, 'new');
  const confirm = {...request, operatorChecks: checked, confirmDigest: ready.confirmDigest};
  for (const change of [{batchId: 'operator-other'}, {operatorChecks: {}}, {statement: evidence, operatorChecks: {}},
    {operatorChecks: {...checked, bankAccountDigest: sha(otherNumber)}}]) {
    assert.throws(() => importStatementBook(db, {...confirm, ...change}), {code: 'bank_statement_confirmation_changed'});
  }
  const registration = db.prepare('UPDATE bank_accounts SET bank_account_no=? WHERE account_set_id=? AND bank_account_id=?');
  try {
    registration.run('****0123', setId, bankAccountId);
    for (const supplied of [{}, checked]) {
      const invalid = verify(supplied);
      assert.deepEqual(invalid.errors, [{code: 'statement_bank_account_unverified'}]);
      assert.equal(invalid.requiredChecks, undefined);
      assert.equal(invalid.confirmDigest, null);
    }
    assert.throws(() => importStatementBook(db, confirm), {code: 'bank_statement_confirmation_changed'});
  } finally { registration.run(accountNumber, setId, bankAccountId); }
  assert.deepEqual(writes(), before);
  const submit = () => act('proof-with-local-checks', () => importStatementBook(db, confirm));
  const receipt = submit();
  const source = receipt.batch.result.statement;
  assert.equal(receipt.batch.importedRows, 1);
  assert.deepEqual(source.operatorChecks, checked);
  assert.equal(source.accountNumbers, undefined);
  assert.equal(source.unitLocation, undefined);
  assert.equal(JSON.stringify([ready, receipt]).includes(accountNumber), false);
  const posted = writes();
  assert.deepEqual(submit(), receipt);
  assert.deepEqual(writes(), posted);

  // 历史回执保留当时已有的取证字段。查询不补写人工证明或单位定位。
  const previousJson = db.prepare('SELECT result_json FROM bank_batches WHERE batch_id=?').get(request.batchId).result_json;
  const historical = JSON.parse(previousJson);
  delete historical.statement.operatorChecks;
  const revise = db.prepare('UPDATE bank_batches SET result_json=? WHERE batch_id=?');
  try {
    revise.run(JSON.stringify(historical), request.batchId);
    const seen = listBatchesView(db, request).find(batch => batch.batchId === request.batchId);
    assert.deepEqual(seen.result.statement, historical.statement);
    assert.equal(db.prepare('SELECT result_json FROM bank_batches WHERE batch_id=?').get(request.batchId).result_json, JSON.stringify(historical));
  } finally { revise.run(previousJson, request.batchId); }
});

test('原件已有声明时不能重复补核，即使两者相同；单项补核的回执保留另一项的原位置', () => {
  const request = item('source-and-operator', ['2026-01-25,22.15,in,SYN-MIXED']);
  const checked = {bankAccountDigest: sha(accountNumber), yuanUnit: 'CNY'};
  const origin = {...request.statement};
  const verify = (statement, operatorChecks) => previewStatementBook(db, {...request, statement, operatorChecks});
  const overridden = verify(origin, checked);
  assert.deepEqual(overridden.errors, [
    {code: 'statement_operator_check_override', field: 'bankAccount'}, {code: 'statement_operator_check_override', field: 'yuanUnit'},
  ]);
  assert.equal(overridden.confirmDigest, null);
  const declared = verify(origin, {});
  const misplaced = {...origin, unitLocation: {page: 8, line: 3}};
  assert.throws(() => importStatementBook(db, {...request, statement: misplaced, confirmDigest: declared.confirmDigest}),
    {code: 'bank_statement_confirmation_changed'});
  assert.throws(() => verify({...origin, unitLocation: {page: 1}}, {}), {code: 'bank_statement_location_invalid'});
  const {unitLocation, ...onlyAccount} = origin;
  const yuan = {yuanUnit: 'CNY'};
  assert.deepEqual(verify(onlyAccount, {}).requiredChecks, ['yuanUnit']);
  const seen = verify(onlyAccount, yuan);
  const result = importStatementBook(db, {...request, statement: onlyAccount, operatorChecks: yuan, confirmDigest: seen.confirmDigest});
  assert.deepEqual(result.batch.result.statement.operatorChecks, yuan);
  assert.deepEqual(result.batch.result.statement.accountNumbers, origin.accountNumbers);
  assert.equal(result.batch.result.statement.unitLocation, undefined);
});

test('业务别名、工作表和流水号若含完整登记账号只在展示时脱敏，真实定位和去重号仍可回查', async () => {
  const {createAccountSet} = await import('../server/accounting.mjs');
  const set = createAccountSet({enterprise: {enterpriseKey: 'SYN-BANK-DISPLAY'}, name: '企业' + accountNumber, start_period: period}).id;
  const source = 'STMT-' + accountNumber;
  registerBankAccount(db, {accountSetId: set, bankAccountId: accountNumber, sourceId: source, bankAccountNo: accountNumber, glAccountCode: '1002'});
  const request = item('display-proof', ['2026-01-26,6.05,in,ID-' + accountNumber]);
  Object.assign(request, {accountSetId: set, bankAccountId: accountNumber, sourceId: source});
  const sheet = '明细' + accountNumber;
  request.statement = {...request.statement, format: 'xlsx', ...declaredSource({sheet, row: 1}), locations: [{sheet, row: 3}]};
  const seen = previewStatementBook(db, request);
  assert.equal(seen.ok, true);
  const masked = '****0123';
  assert.deepEqual([seen.scope.accountSetName, seen.scope.bankAccountId, seen.scope.registeredSourceId, seen.sourceId],
    ['企业' + masked, masked, 'STMT-' + masked, 'STMT-' + masked]);
  assert.deepEqual([seen.rows[0].location.sheet, seen.rows[0].refId], ['明细' + masked, 'ID-' + masked]);
  const receipt = importStatementBook(db, {...request, confirmDigest: seen.confirmDigest});
  assert.deepEqual(receipt.batch.result.statement.locations, [{sheet, row: 3}]);
  assert.equal(db.prepare('SELECT bank_ref_id FROM bank_transactions WHERE id=?').get(receipt.transactionIds[0]).bank_ref_id, 'ID-' + accountNumber);
  assert.equal(JSON.stringify(redactStatementDisplay(receipt, accountNumber)).includes(accountNumber), false);
  const decorated = '００１２　３４５６－７８９０　０１２３';
  const sample = {name: decorated + '.xlsx', rows: [{summary: '借 ' + accountNumber}], confirmDigest: accountNumber.padEnd(64, 'a'), value: null};
  assert.deepEqual(redactStatementDisplay(sample, accountNumber), {
    name: masked + '.xlsx', rows: [{summary: '借 ' + masked}], confirmDigest: sample.confirmDigest, value: null,
  });
  assert.equal(sample.name, decorated + '.xlsx');
});

test('Excel 打印页眉页脚的账号定位原样留存，流水仍须具备真实工作表行号', () => {
  const request = item('account-print', ['2026-01-27,31.06,out,SYN-PRINT']);
  request.statement.format = 'xlsx';
  request.statement.locations = [{sheet: '银行明细', row: 8}];
  request.statement.unitLocation = {sheet: '银行明细', section: 'sheetName'};
  for (const section of ['printHeader', 'printFooter']) {
    for (const variant of ['odd', 'even', 'first', 'all']) {
      const location = {sheet: '银行明细', section, variant};
      request.statement.accountNumbers = [{digest: sha(otherNumber), location}];
      const view = previewStatementBook(db, request);
      assert.deepEqual(view.errors, [{code: 'statement_bank_account_mismatch', location}]);
      assert.equal(view.confirmDigest, null);
    }
  }
  const location = {sheet: '银行明细', section: 'printFooter', variant: 'even'};
  request.statement.accountNumbers = [{digest: sha(accountNumber), location}];
  const accepted = previewStatementBook(db, request);
  assert.equal(accepted.ok, true);
  const result = importStatementBook(db, {...request, confirmDigest: accepted.confirmDigest});
  assert.deepEqual(result.batch.result.statement.accountNumbers[0].location, location);
  for (const invalid of [{...location, variant: 'last'}, {...location, section: 'footer'}, {...location, row: 2}]) {
    request.statement.accountNumbers[0].location = invalid;
    assert.throws(() => previewStatementBook(db, request), {code: 'bank_statement_location_invalid'});
  }
  request.statement.accountNumbers[0].location = location;
  for (const invalid of [location, {...location, row: 8}]) {
    request.statement.locations = [invalid];
    assert.throws(() => previewStatementBook(db, request), {code: 'bank_statement_location_invalid'});
  }
});

test('同一原件换批后的两行歧义可分次裁定，所有回放都追到同一流水，旧回执只读复查', () => {
  function submit(q) {
    const view = previewStatementBook(db, q);
    assert.equal(view.ok, true);
    return importStatementBook(db, {...q, confirmDigest: view.confirmDigest});
  }
  const seed = item('retry-seed', ['2026-01-28,12.86,in,', '2026-01-29,21.40,out,']);
  const initial = count('bank_transactions');
  const original = submit(seed);
  const claim = item('retry-claim', ['2026-01-28,12.86,in,SYN-RETRY-A', '2026-01-29,21.40,out,SYN-RETRY-B']);
  const aliases = ['retry-receipt-a', 'retry-receipt-b'].map(batchId => ({...claim, batchId}));
  for (const q of [claim, ...aliases]) assert.equal(submit(q).batch.status, 'pending_review');
  const scope = [setId, bankAccountId];
  const claims = db.prepare('SELECT id FROM bank_ambiguities WHERE account_set_id=? AND bank_account_id=? AND batch_id=? ORDER BY row_index')
    .all(...scope, claim.batchId);
  const receiptSnapshots = () => db.prepare("SELECT batch_id,result_json FROM bank_batches WHERE account_set_id=? AND bank_account_id=? AND batch_id LIKE 'retry-%' ORDER BY batch_id")
    .all(...scope);
  const live = () => listBatchesView(db, claim).filter(b => [claim, ...aliases].some(q => q.batchId === b.batchId))
    .map(b => [b.status, b.pendingAmbiguities]);
  const physicalLinks = () => db.prepare('SELECT transaction_id FROM bank_batch_rows WHERE account_set_id=? AND bank_account_id=? AND batch_id=? ORDER BY row_index')
    .all(...scope, aliases[0].batchId).map(row => row.transaction_id);
  const receiptBefore = receiptSnapshots();
  const pendingBefore = live();
  function resolve(index, decision) {
    return resolveAmbiguity(db, {accountSetId: setId, bankAccountId, ambiguityId: claims[index].id,
      decision, reason: '合成对照单复核', ...(decision === 'same' && {transactionId: original.transactionIds[index]})}).transactionId;
  }
  const first = resolve(0, 'same');
  const partial = live();
  assert.deepEqual(physicalLinks(), [first, null]);
  for (const q of aliases) assert.deepEqual(previewStatementBook(db, q).rows.map(r => r.status), ['duplicate', 'suspected']);
  const second = resolve(1, 'distinct');
  assert.deepEqual(pendingBefore, Array(3).fill(['pending_review', 2]));
  assert.deepEqual(partial, Array(3).fill(['pending_review', 1]));
  assert.deepEqual(live(), Array(3).fill(['completed', 0]));
  assert.deepEqual(receiptSnapshots(), receiptBefore);
  assert.deepEqual(physicalLinks(), [first, second]);
  assert.equal(count('bank_transactions'), initial + 3);
  assert.notEqual(second, original.transactionIds[1]);
  const persisted = db.prepare('SELECT status FROM bank_batches WHERE account_set_id=? AND bank_account_id=? AND batch_id=?');
  for (const q of aliases) assert.equal(persisted.get(...scope, q.batchId).status, 'completed');

  // 模拟上版遗留的回放行与批次，真实裁定和原始审计保留。让下次选到这份历史回执。
  const legacy = aliases[0];
  db.prepare('UPDATE bank_batch_rows SET transaction_id=NULL WHERE account_set_id=? AND bank_account_id=? AND batch_id=?').run(...scope, legacy.batchId);
  db.prepare("UPDATE bank_batches SET status='pending_review',created_at='2000-01-01' WHERE account_set_id=? AND bank_account_id=? AND batch_id=?")
    .run(...scope, legacy.batchId);
  const changes = () => db.prepare('SELECT total_changes() n').get().n;
  const priorChanges = changes();
  for (const q of [claim, ...aliases]) {
    assert.deepEqual(previewStatementBook(db, q).rows.map(row => [row.status, row.transactionId]), [['duplicate', first], ['duplicate', second]]);
  }
  assert.deepEqual(live(), Array(3).fill(['completed', 0]));
  assert.deepEqual(receiptSnapshots(), receiptBefore);
  assert.equal(changes(), priorChanges);
  const later = submit({...claim, batchId: 'retry-later'});
  assert.equal(later.batch.result.replayOfBatchId, legacy.batchId);
  assert.deepEqual([later.batch.status, later.batch.reusedRows, later.batch.ambiguousRows], ['completed', 2, 0]);
  assert.equal(count('bank_transactions'), initial + 3);
});

test('两笔无稳定号的同文件相似行保留给人确认；不同原件相同特征进入原有歧义队列', () => {
  const lines = Array(2).fill('2026-01-08,6.54,in,');
  const request = item('two-lines', lines);
  const preview = previewStatementBook(db, request);
  assert.deepEqual(preview.rows.map(row => [row.status, row.similarRowsInFile]), [['new', 2], ['new', 2]]);
  const first = importStatementBook(db, {...request, confirmDigest: preview.confirmDigest});
  assert.equal(first.batch.importedRows, 2);
  const after = count('bank_transactions');
  const next = item('suspected', lines.slice(0, 1), 'another physical original');
  const suspected = previewStatementBook(db, next);
  assert.equal(suspected.rows[0].status, 'suspected');
  assert.equal(suspected.rows[0].candidateCount, 2);
  const pending = importStatementBook(db, {...next, confirmDigest: suspected.confirmDigest});
  assert.equal(pending.batch.ambiguousRows, 1);
  assert.equal(count('bank_transactions'), after);
  const changed = {...request, batchId: 'reinterpreted', csvText: request.csvText.replaceAll('6.54', '7.54')};
  assert.equal(previewStatementBook(db, changed).errors[0].code, 'bank_statement_interpretation_changed');
});

test('同 PDF 不会因 OCR 行号完全漂移而重复入库，同 Excel 可分别导入互不相同的工作表', () => {
  const paper = item('same-pdf', ['2026-01-12,26.82,in,']);
  importStatementBook(db, {...paper, confirmDigest: previewStatementBook(db, paper).confirmDigest});
  const moved = {...paper, batchId: 'moved-line', csvText: paper.csvText.replace('26.82','28.62'),
    statement: {...paper.statement, locations: [{page: 7, line: 400}]}};
  assert.equal(previewStatementBook(db, moved).errors[0].code, 'bank_statement_interpretation_changed');
  const sheet = (batchId, name, amount) => {
    const x = item(batchId, [`2026-01-13,${amount},out,`], 'one workbook');
    x.statement = {sha256: x.statement.sha256, format: 'xlsx', ...declaredSource({sheet: name, row: 1}), locations: [{sheet: name, row: 3}]};
    return x;
  };
  for (const request of [sheet('sheet-one', '账户明细一', '3.57'), sheet('sheet-two', '账户明细二', '6.81')]) {
    const view = previewStatementBook(db, request);
    assert.equal(view.rows[0].status, 'new');
    assert.equal(importStatementBook(db, {...request, confirmDigest: view.confirmDigest}).batch.importedRows, 1);
  }
  const changed = sheet('new-row', '账户明细一', '9.45');
  changed.statement.locations[0].row = 72;
  assert.equal(previewStatementBook(db, changed).errors[0].code, 'bank_statement_interpretation_changed');
});

test('跨格式同日同向同额且有一侧缺流水号：人工 same 复用原流水，distinct 保留新流水号、余额，重复判定不占两笔', () => {
  function source(batchId, date, reference, memo, balance) {
    const q = item(batchId, []);
    q.mapping = {...mapping, columns: {...mapping.columns, summary: 'memo', balance: 'balance'}};
    q.csvText = `date,amount,flow,reference,memo,balance\n${date},27.36,in,${reference},${memo},${balance}`;
    q.statement = {sha256: sha(batchId), format: reference ? 'xlsx' : 'png', ...declaredSource(reference ? {sheet: '账户明细', row: 1} : {page: 1, line: 1}),
      locations: [reference ? {sheet: '账户明细', row: 4} : {page: 1, line: 4}]};
    return q;
  }
  function submit(q, expected) {
    const view = previewStatementBook(db, q);
    assert.equal(view.rows[0].status, expected);
    assert.equal(view.ok, true);
    return importStatementBook(db, {...q, confirmDigest: view.confirmDigest});
  }
  function decision(q, how, transactionId) {
    const {id} = db.prepare('SELECT id FROM bank_ambiguities WHERE batch_id=?').get(q.batchId);
    return resolveAmbiguity(db, {accountSetId: setId, bankAccountId, ambiguityId: id, decision: how, transactionId, reason: '合成原件复核'});
  }
  const original = source('photo-without-ref', '2026-01-14', '', '到 账', '103.74');
  const first = submit(original, 'new').transactionIds[0];
  const numbered = source('xlsx-later', '2026-01-14', 'SYN-LATER-101', '到账', '103.74');
  const another = source('xlsx-another', '2026-01-14', 'SYN-LATER-101', '到账', '103.74');
  assert.equal(submit(numbered, 'suspected').batch.importedRows, 0);
  submit(another, 'suspected');
  assert.equal(decision(numbered, 'same', first).resolved, true);
  assert.throws(() => decision(another, 'distinct'), {code: 'bank_statement_reference_bound'});
  assert.equal(decision(another, 'same', first).resolved, true);
  const originalRow = db.prepare('SELECT bank_ref_id, summary FROM bank_transactions WHERE id=?').get(first);
  assert.equal(originalRow.bank_ref_id, null);
  assert.equal(originalRow.summary, '到 账');
  assert.equal(submit(source('other-copy', '2026-01-14', 'SYN-LATER-101', '到账', '103.74'), 'duplicate').batch.reusedRows, 1);
  assert.equal(submit(source('different-stable-id', '2026-01-14', 'SYN-LATER-102', '到账', '103.74'), 'new').batch.importedRows, 1);

  const {statement, ...legacy} = source('legacy-same', '2026-01-14', 'SYN-LATER-101', '到账', '103.74');
  const beforeLegacy = count('bank_transactions');
  const reused = importBankBatch(db, legacy);
  assert.deepEqual([reused.batch.importedRows, reused.batch.reusedRows, reused.rows[0].transaction_id], [0, 1, first]);
  assert.throws(() => importBankBatch(db, {...legacy, batchId: 'legacy-content-conflict',
    csvText: legacy.csvText.replace('27.36', '27.37')}), {code: 'source_transaction_content_changed'});
  assert.equal(count('bank_transactions'), beforeLegacy);
  for (const scope of [{accountSetId: otherSet}, {sourceId: 'SYN-OTHER-SOURCE'}]) {
    const own = importBankBatch(db, {...legacy, ...scope, batchId: 'legacy-own-source'});
    assert.equal(own.batch.importedRows, 1);
    assert.notEqual(own.rows[0].transaction_id, first);
  }

  const next = source('photo-to-distinguish', '2026-01-15', '', '清 算', '57.92');
  submit(next, 'new');
  const separate = source('xlsx-distinct', '2026-01-15', 'SYN-DIFFERENT', '清算', '85.28');
  const secondPending = source('xlsx-distinct-copy', '2026-01-15', 'SYN-DIFFERENT', '清算', '85.28');
  submit(separate, 'suspected');
  submit(secondPending, 'suspected');
  assert.equal(decision(separate, 'distinct').resolved, true);
  const added = db.prepare('SELECT id, balance_after_cents, bank_ref_id FROM bank_transactions WHERE bank_ref_id=?').get('SYN-DIFFERENT');
  assert.equal(added.balance_after_cents, 8528);
  assert.throws(() => decision(secondPending, 'distinct'), {code: 'bank_statement_reference_bound'});
  assert.equal(decision(secondPending, 'same', added.id).resolved, true);
});

test('预览后另一入口已写入，旧确认失效；稳定流水号的金额冲突、坏行不允许部分提交', () => {
  const request = item('stale', ['2026-01-09,40.01,out,SYN-003']);
  const first = previewStatementBook(db, request);
  const {statement, ...legacy} = request;
  importBankBatch(db, {...legacy, batchId: 'csv-first'});
  assert.throws(() => importStatementBook(db, {...request, confirmDigest: first.confirmDigest}), {code: 'bank_statement_confirmation_changed'});
  assert.equal(previewStatementBook(db, request).rows[0].status, 'duplicate');
  const edit = item('conflict', ['2026-01-09,40.02,out,SYN-003']);
  const conflict = previewStatementBook(db, edit);
  assert.equal(conflict.rows[0].status, 'conflict');
  assert.equal(conflict.errors[0].code, 'source_transaction_content_changed');
  assert.equal(conflict.confirmDigest, null);
  const bad = item('bad', ['2026-01-09,10,in,', '2026-01-09,?,in,']);
  const invalid = previewStatementBook(db, bad);
  assert.equal(invalid.ok, false);
  assert.deepEqual(invalid.errors[0].location, bad.statement.locations[1]);
  assert.equal(invalid.confirmDigest, null);
});

test('导入中途失败整批回滚，失败批次记录实际原件摘要，解除故障后按原预览重试', () => {
  const request = item('rollback', ['2026-01-10,12.01,in,SYN-004', '2026-01-11,9.64,out,SYN-005']);
  const confirmDigest = previewStatementBook(db, request).confirmDigest;
  const savedCount = count('bank_transactions');
  db.exec(`CREATE TEMP TRIGGER statement_test_failure BEFORE INSERT ON bank_transactions
    WHEN NEW.bank_ref_id='SYN-005' BEGIN SELECT RAISE(ABORT,'synthetic'); END;`);
  try { assert.throws(() => importStatementBook(db, {...request, confirmDigest})); }
  finally { db.exec('DROP TRIGGER statement_test_failure'); }
  assert.equal(count('bank_transactions'), savedCount);
  const failed = listBatchesView(db, request).find(batch => batch.batchId === request.batchId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.contentSha256, request.statement.sha256);
  const result = importStatementBook(db, {...request, confirmDigest});
  assert.equal(result.batch.importedRows, 2);
  assert.equal(count('bank_transactions'), savedCount + 2);
});
