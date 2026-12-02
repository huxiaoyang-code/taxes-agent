import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {loadQuarterWorkspace, openQuarterHost, prepareQuarterWorkspace, PRODUCT_ROOT} from '../scripts/quarter-host.mjs';

function site() {
  const root = mkdtempSync(join(tmpdir(), 'quarter-bound-')), materialsDir = join(root, '原件');
  mkdirSync(materialsDir);
  writeFileSync(join(materialsDir, '业务委托.md'), '请核对第一季度的账、期初和登记月份。');
  const result = prepareQuarterWorkspace({materialsDir, workspace:join(root,'QuarterBooks'), maintenanceDir:join(root,'维护')});
  return loadQuarterWorkspace(result.workspace);
}
const meta = {name:'季度账套', start_period:'2026-01', accounting_standard:'小企业会计准则', taxpayer_type:'小规模纳税人'};
const register = enterpriseKey => ({...meta, enterprise:{enterpriseKey}, operationId:randomUUID()});
const receiptPath = config => join(config.workspace, '.finance', 'quarter-account', 'receipt.json');
const typed = result => {
  assert.notEqual(result?.isError, true, JSON.stringify(result));
  assert.equal(result?.structuredContent?.ok, true, JSON.stringify(result));
  assert.equal(result?._meta?.quarterBinding, undefined, JSON.stringify(result));
  return result.structuredContent;
};
function readDb(config, select) {
  const db = new DatabaseSync(config.databasePath, {readOnly:true});
  try { return select(db); } finally { db.close(); }
}
async function terminal(config) {
  // Windows 的等价路径拼写也须接回同一物理现场。
  const workspace = process.platform === 'win32' ? config.workspace.replace('QuarterBooks','quarterbooks') : config.workspace;
  const cli = spawn(process.execPath, [join(PRODUCT_ROOT,'06-workbench/scripts/quarter-session.mjs'),'--workspace',workspace],
    {stdio:['pipe','pipe','pipe'],windowsHide:true});
  const ended = new Promise(resolve => cli.once('close', resolve));
  const lines = createInterface({input:cli.stdout})[Symbol.asyncIterator]();
  let errors = '';
  cli.stderr.on('data', chunk => { errors += chunk; });
  async function receive() {
    const line = await lines.next();
    assert.equal(line.done, false, errors);
    return JSON.parse(line.value);
  }
  assert.equal((await receive()).ready, true);
  return {async request(request) { cli.stdin.write(JSON.stringify(request)+'\n'); return receive(); },
    async close() { cli.stdin.end(JSON.stringify({method:'close'})+'\n'); assert.equal(await ended, 0, errors); }};
}

test('真实季度终端按回执选择非首行账套，同月复用进程，跨月到三月并拒绝越季', async () => {
  const config = site();
  const web = await openQuarterHost(config);
  const other = register('合成参照企业');
  try {
    const response = await fetch(web.apiBase+'/api/account-sets', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(other)});
    assert.equal(response.status, 201);
  } finally { await web.close(); }
  // 模拟旧版季度目录：只有原 .quarter-host.json 和既有账库，没有账套绑定。
  renameSync(join(config.workspace,'.finance'), join(config.workspace,'旧现场备查'));
  const cli = await terminal(config);
  const invoke = (tool,args) => cli.request({tool,args});
  let accountSetId;
  try {
    assert.equal((await invoke('account_context',{accountSetId:1})).result.structuredContent.error,'finance_memory_session_required');
    const create = await invoke('account_set_create', register('合成季度本企业'));
    accountSetId = typed(create.result).accountSetId;
    const row = readDb(config, db => db.prepare('SELECT account_set_id,enterprise_key FROM import_enterprise_account_sets WHERE enterprise_key=?').get('合成季度本企业'));
    assert.equal(row.account_set_id, accountSetId);
    assert.notEqual(accountSetId, 1);
    const context = typed((await invoke('account_context',{accountSetId})).result);
    assert.equal(context.projection.startPeriod,'2026-01');
    for (const period of ['2026-02','2026-03','2026-02']) {
      assert.equal(typed((await invoke('period_set_status',{accountSetId,period,status:'open'})).result).projection.period, period);
    }
    assert.match((await invoke('period_set_status',{accountSetId,period:'2026-04',status:'open'})).message,/第一季度/);
    assert.equal((await invoke('account_context',{accountSetId:1})).result.isError,true);
    assert.equal((await invoke('account_set_create',register('合成不属此工作区'))).result.isError,true);
    assert.equal(typed((await invoke('account_context',{accountSetId})).result).projection.periodCount,3);
    const report = (await invoke('finance_quarter_review',{target:{accountSetId,period:'2026-03'}})).result;
    assert.notEqual(report.isError,true,JSON.stringify(report));
    const bundle = JSON.parse(readFileSync(report.structuredContent.bundleRef));
    assert.deepEqual([bundle.scope.enterpriseKey,bundle.scope.accountSetId,bundle.scope.period],['合成季度本企业',accountSetId,'2026-03']);
    assert.ok(existsSync(report.structuredContent.reportRef));
  } finally { await cli.close(); }
  const sessions = join(config.workspace,'.finance','quarter-connections');
  const run = join(sessions,readdirSync(sessions)[0]);
  assert.deepEqual(readdirSync(run).sort(),['2026-01','2026-02','2026-03','unbound']);
  for (const period of ['2026-01','2026-02','2026-03']) {
    const {scope,auditDir} = JSON.parse(readFileSync(join(run,period,'.finance','business-session.json')));
    assert.deepEqual([scope.accountSetId,scope.enterpriseKey,scope.period,auditDir],[accountSetId,'合成季度本企业',period,config.auditDir]);
  }
  assert.deepEqual(readDb(config,db=>db.prepare('SELECT period FROM periods WHERE account_set_id=? ORDER BY period').all(accountSetId).map(x=>x.period)),
    ['2026-01','2026-02','2026-03']);
  const reopened = await openQuarterHost(config);
  try {
    assert.equal(typed(await reopened.call('account_context', {accountSetId})).projection.startPeriod,'2026-01');
    const rows = await (await fetch(reopened.apiBase+'/api/account-sets')).json();
    assert.deepEqual(rows.map(row=>row.id).sort(),[1,accountSetId]);
  } finally { await reopened.close(); }
  const path = receiptPath(config), receipt = JSON.parse(readFileSync(path));
  writeFileSync(path, JSON.stringify({...receipt,accountSetId:1,enterpriseKey:other.enterprise.enterpriseKey}));
  await assert.rejects(openQuarterHost(config),/回执不一致/);
  writeFileSync(path,JSON.stringify(receipt));
  const recorded = join(config.auditDir,receipt.callId);
  renameSync(recorded,recorded+'.saved');
  await assert.rejects(openQuarterHost(config),/原始调用回执缺失/);
});

for (const tool of ['legacy_book_import','book_import_incremental']) {
  test(tool+' 的预检保留未绑定，正式回执接续查账并核实原期初', async () => {
    const config = site(), host = await openQuarterHost(config);
    const openings = 'code,debit,credit\n1002,81.27,0\n3001,0,81.27\n';
    const enterpriseKey = '合成季度导入', enterprise = {enterpriseKey};
    const original = {meta,texts:{openings},...(tool==='legacy_book_import'?{enterprise}:{source:{enterpriseKey,system:'合成账簿'},batchId:'quarter-first'})};
    const commit = {...original,dryRun:false,operationId:randomUUID()};
    let id;
    try {
      const blocked = await host.call(tool,{...original, dryRun:false, texts:{...original.texts,meta:'启用期间,2026-04\n'}});
      assert.equal(blocked.isError,true,JSON.stringify(blocked));
      assert.equal(blocked.structuredContent.error.code,'period_invalid');
      const voucherCsv = '期间,日期,字号,凭证号,摘要,科目编码,借方,贷方\n2026-04,2026-04-03,记,1,收入,1002,5,0\n2026-04,2026-04-03,记,1,收入,5001,0,5\n';
      const outside = await host.call(tool,{...original,dryRun:false,texts:{...original.texts,vouchers:voucherCsv}});
      assert.equal(outside.structuredContent.error.code,'period_invalid');
      assert.equal(readDb(config,db=>db.prepare('SELECT COUNT(*) n FROM account_sets').get().n),0);
      assert.equal(typed(await host.call(tool,original)).applied,false);
      assert.equal(existsSync(receiptPath(config)),false);
      assert.equal((await host.call('account_context',{accountSetId:1})).isError,true);
      const response = await host.call(tool,commit);
      const created = typed(response);
      assert.equal(created.applied,true);
      id = created.accountSetId;
      assert.equal(JSON.parse(readFileSync(receiptPath(config))).callId,response._meta.financeCall.callId);
      assert.equal(typed(await host.call('account_context',{accountSetId:id})).projection.startPeriod,'2026-01');
      assert.deepEqual(readDb(config,db=>db.prepare('SELECT code,debit,credit FROM opening_balances WHERE account_set_id=? ORDER BY code').all(id).map(r=>[r.code,r.debit,r.credit])),
        [['1002',81.27,0],['3001',0,81.27]]);
      if (tool==='book_import_incremental') {
        const append = {source:original.source,batchId:'quarter-preview-append',accountSetId:id,meta,
          texts:{accounts:'code,name,category,direction\n100201,季度备用,资产,debit\n'}};
        const webPreview = args => fetch(host.apiBase+'/api/import/incremental', {method:'POST',
          headers:{'content-type':'application/json'},body:JSON.stringify(args)});
        const preview = await webPreview(append);
        assert.equal(preview.status,200);
        assert.equal((await preview.json()).status,'preview');
        assert.equal(typed(await host.call(tool,append)).applied,false);
        const earlier = {...append,meta:{...meta,start_period:'2025-12'}};
        const conflict = await webPreview(earlier);
        assert.equal(conflict.status,409);
        const reasons = (await conflict.json()).conflicts;
        assert.deepEqual(reasons.map(row=>[row.code,row.existing,row.incoming]),
          [['account_set_start_period_mismatch','2026-01','2025-12']]);
        for (const args of [earlier,{...earlier,mode:'append'}]) {
          const rejected = await host.call(tool,args);
          assert.equal(rejected.structuredContent.error.code,'import_conflict',JSON.stringify({mode:args.mode,rejected}));
        }
      }
    } finally { await host.close(); }
    const reopened = await openQuarterHost(config);
    try {
      assert.equal(typed(await reopened.call('account_context',{accountSetId:id})).accountSetId,id);
      // 增量同批在另一 stdio 的结果由原账库/原操作决定。
      if (tool==='book_import_incremental') assert.equal(typed(await reopened.call(tool,commit)).accountSetId,id);
    } finally { await reopened.close(); }
  });
}

test('失败后可修正，两个终端并发首次建账只接受一家，另一个终端可接回实际账套', async () => {
  const config = site(), [first,second] = await Promise.all([openQuarterHost(config),openQuarterHost(config)]);
  try {
    const bad = await first.call('account_set_create',{...register('合成错误输入'),profileId:'unknown-profile'});
    assert.equal(bad.isError,true);
    assert.equal(existsSync(receiptPath(config)),false);
    const requests = [register('合成并发甲'),register('合成并发乙')];
    const responses = await Promise.allSettled([first.call('account_set_create',requests[0]),second.call('account_set_create',requests[1])]);
    const successes = responses.filter(r=>r.status==='fulfilled' && r.value.structuredContent?.applied===true);
    assert.equal(successes.length,1,JSON.stringify(responses));
    const id = typed(successes[0].value).accountSetId;
    const rows = readDb(config,db=>db.prepare('SELECT account_set_id,enterprise_key FROM import_enterprise_account_sets').all());
    assert.equal(rows.length,1);
    assert.equal(rows[0].account_set_id,id);
    const queries = await Promise.all([first.call('account_context',{accountSetId:id}),second.call('account_context',{accountSetId:id})]);
    for (const result of queries) assert.equal(typed(result).projection.accountSetId,id);
    const more = await Promise.all(['2026-02','2026-03'].map(period=>first.call('period_set_status',{accountSetId:id,period,status:'open'})));
    assert.deepEqual(more.map(r=>typed(r).projection.period),['2026-02','2026-03']);
  } finally { await Promise.all([first.close(),second.close()]); }
});

test('绑定后原库缺失及同实例同号物理副本均拒绝，原文件恢复可接回', async () => {
  const config = site(), host = await openQuarterHost(config);
  const action = register('合成核实原库');
  let id;
  try { id = typed(await host.call('account_set_create',action)).accountSetId; }
  finally { await host.close(); }
  const file = config.databasePath, saved = file+'.original';
  const db = new DatabaseSync(file);
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close(); }
  renameSync(file,saved);
  await assert.rejects(openQuarterHost(config),/缺失/);
  assert.equal(existsSync(file),false);
  copyFileSync(saved,file);
  assert.equal(readDb(config,conn=>conn.prepare('SELECT id FROM account_sets').get().id),id);
  await assert.rejects(openQuarterHost(config),/不一致/);
  renameSync(file,file+'.copy');
  renameSync(saved,file);
  const reopened = await openQuarterHost(config);
  try {
    assert.equal(typed(await reopened.call('account_set_create',action)).accountSetId,id);
    assert.equal(typed(await reopened.call('account_context',{accountSetId:id})).accountSetId,id);
  } finally { await reopened.close(); }
});
