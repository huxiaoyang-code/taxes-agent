import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {backup, DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import {McpStdioClient} from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import {localEnv, writeFixtureOptions} from './helpers/voucher-period-write-case.mjs';
import {syntheticPostingTool} from './helpers/synthetic-posting-evidence.mjs';
import {post, startServer, WORKBENCH} from './local-audit-http.test.mjs';

const tool = 'book_import_incremental';
const period = '2026-03';
const meta = {name:'合成导入甲', start_period:period, taxpayer_type:'小规模纳税人', accounting_standard:'小企业会计准则'};
const source = {enterpriseKey:'SYNTHETIC-RECEIPT-A', system:'合成旧账'};
const opening = [{code:'1002',debit:139.42}, {code:'3001',credit:139.42}];
const json = path => JSON.parse(readFileSync(path, 'utf8'));

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'builtin-import-receipt-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const options = writeFixtureOptions(root), data = join(root,'data');
  const env = localEnv(root, data, options.source);
  const web = await startServer({root,env});
  await web.close();
  const file = join(data,'workbench.db');
  function workspace(label, database=file) {
    const cwd = join(root,label), selectedEnv = {...env, FINANCE_DATABASE_PATH:database};
    const cli = (...args) => execFileSync(process.execPath,args,{cwd:root,env:selectedEnv,windowsHide:true,stdio:'pipe'});
    cli(join(WORKBENCH,'scripts/finance-host-config.mjs'),'--host','claude-code','--node',process.execPath,
      '--model-backend','builtin','--api-base',web.base,'--database',database,'--source-root',options.source,
      '--audit-dir',env.FINANCE_AUDIT_DIR,'--out',cwd);
    return {
      bind(id) {cli(join(cwd,'start-business-session.mjs'),'--account-set-id',String(id),'--period',period,'--prepare-only');},
      async call(input, name=tool) {
        const config = json(join(cwd,'.mcp.json')).mcpServers.finance;
        const clean = Object.fromEntries(Object.keys(process.env).filter(key => !(key in selectedEnv)).map(key => [key,undefined]));
        const client = new McpStdioClient(config.args[0], {cwd, env:{...clean, ...selectedEnv, ...config.env,
          WRITE_TEST_TRACE:options.trace, WRITE_TEST_REFS:options.refs, WRITE_TEST_OTHER:'99',
          NODE_OPTIONS:'--import='+pathToFileURL(options.observer).href}}).start();
        try {
          const init = await client.initialize('synthetic-import-receipt');
          assert.equal(init.result.protocolVersion,'2025-06-18');
          return await client.call(name,input);
        } finally {await client.close();}
      },
    };
  }
  function raw(ref) {
    return readFileSync(options.refs,'utf8').trim().split('\n').map(line => JSON.parse(line))
      .find(row => row.ref === ref)?.raw.body.value;
  }
  return {root, env, sourceRoot:options.source, file, workspace, raw, host:workspace('operator')};
}

function state(file) {
  const db = new DatabaseSync(file,{readOnly:true});
  try {
    db.exec('BEGIN');
    return Object.fromEntries(['account_sets','accounts','opening_balances','periods','vouchers','voucher_entries',
      'import_batches','import_voucher_sources','import_batch_vouchers','import_enterprise_account_sets',
      'import_source_bindings','audit_operations','audit_events'].map(table =>
      [table, db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()]));
  } finally {db.close();}
}

function success(reply) {
  assert.equal(reply.isError,false,reply.text);
  assert.equal(reply.structured.ok,true,reply.text);
  return reply.structured;
}
function review(reply) {
  assert.equal(reply.isError,true,reply.text);
  assert.equal(reply.structured.error.code,'audit_result_unavailable',reply.text);
  assert.equal(reply.structured.needsLocalReview,true);
  assert.equal(reply.structured.applied,true);
  assert.equal(reply.structured.localRef,null);
}

test('冷建账后由新宿主从原数据库和原操作回执恢复摘要及完整明细', async t => {
  const site = await fixture(t);
  const args = {source,batchId:'initial',operationId:'original-create',dryRun:false,meta,
    texts:{openings:'code,debit,credit\n1002,139.42,0\n3001,0,139.42\n'}};
  const empty = state(site.file);
  assert.equal(success(await site.host.call({...args,dryRun:true})).projection.status,'preview');
  assert.deepEqual(state(site.file),empty);
  const first = success(await site.host.call(args)), applied = state(site.file);
  assert.equal(first.projection.openingBalancesApplied,2);
  assert.equal(first.accountSetId,1);
  const rebuilt = success(await site.host.call(args));
  assert.deepEqual(rebuilt.projection,first.projection);
  assert.notEqual(rebuilt.localRef,first.localRef);
  assert.deepEqual(site.raw(rebuilt.localRef),site.raw(first.localRef));
  assert.deepEqual(state(site.file),applied);
  const newer = {...args, operationId:'same-batch-another-operation'};
  const replay = success(await site.host.call(newer)), after = state(site.file);
  assert.equal(replay.projection.status,'idempotent_replay');
  assert.equal(replay.projection.openingBalancesApplied,0);
  assert.deepEqual(success(await site.host.call(newer)).projection,replay.projection);
  assert.deepEqual(state(site.file),after);
  assert.equal(after.import_batches[0].attempts,1);
  assert.deepEqual(after.opening_balances,applied.opening_balances);
  assert.equal(after.audit_operations.length,2);
  site.host.bind(1);
  assert.equal((await site.host.call({...args,batchId:'another-batch'})).structured.error.code,'audit_operation_conflict');
  assert.equal((await site.host.call({...args,texts:{openings:'code,debit,credit\n1002,8,0\n3001,0,8\n'}})).structured.error.code,'audit_operation_conflict');
  assert.match((await site.host.call({...args, source:{...source,enterpriseKey:'SYNTHETIC-OTHER'}})).text,/finance_memory_session_conflict/);
  assert.deepEqual(state(site.file),after);

  // 新工作区自己采纳同实例的 SQLite 副本；即使给它原调用记录，也不能领取旧文件的成功。
  const clone = join(site.root,'copy','workbench.db');
  mkdirSync(join(site.root,'copy'));
  const db = new DatabaseSync(site.file,{readOnly:true});
  try {await backup(db,clone);} finally {db.close();}
  const copy = site.workspace('copied-workspace',clone);
  review(await copy.call(args));
  assert.deepEqual(state(clone),after);

  // 分别破坏原批次计数、实际余额，已完成的原操作继续提示核对。
  const corrupt = new DatabaseSync(site.file);
  try {
    corrupt.prepare("UPDATE import_batches SET result_json=json_set(result_json,'$.openingBalancesApplied',0) WHERE batch_id=?").run(args.batchId);
    review(await site.host.call(args));
    corrupt.prepare('UPDATE import_batches SET result_json=? WHERE batch_id=?').run(after.import_batches[0].result_json,args.batchId);
    corrupt.prepare('UPDATE opening_balances SET debit=17 WHERE code=?').run('1002');
    review(await site.host.call(args));
  } finally {corrupt.close();}
  assert.equal(state(site.file).opening_balances.find(row => row.code==='1002').debit,17);
});

test('冷追加的原操作保留首次科目计划、期初和凭证号，并发重试只提交一次', async t => {
  const site = await fixture(t), book = success(await site.host.call({...meta,enterprise:source},'account_set_create'));
  site.host.bind(book.accountSetId);
  const args = syntheticPostingTool(tool,{batchId:'append',operationId:'original-append', accountSetId:book.accountSetId,
    mode:'append',confirmNewBinding:true,dryRun:false,source,payload:{account_set:meta,opening_balances:opening,
      accounts:[{code:'1002',name:'银行存款',category:'资产',direction:'debit'},{code:'9988',name:'合成明细',category:'资产',direction:'debit'}],
      vouchers:[{sourceVoucherId:'new-voucher',period,date:period+'-09',summary:'合成业务',entries:[
        {code:'1002',debit:32.71,summary:'合成业务'},{code:'5001',credit:32.71,summary:'合成业务'}]}]}},site.sourceRoot);
  const before = state(site.file);
  assert.equal(success(await site.host.call({...args,dryRun:true})).projection.status,'preview');
  assert.deepEqual(state(site.file),before);
  const attempts = await Promise.all([site.host.call(args),site.host.call(args)]);
  const first = success(attempts.find(reply => !reply.isError));
  for (const reply of attempts.filter(value => value.isError)) assert.match(reply.text,/busy|lock_|temporar|finance_target_unavailable|audit_result_unavailable|operation_failed/);
  const after = state(site.file);
  assert.deepEqual([first.projection.accountsAdded, first.projection.openingBalancesApplied, first.projection.vouchersCreated],[1,2,1]);
  assert.equal(after.vouchers.length,1);
  assert.equal(after.import_batches[0].attempts,1);
  assert.equal(after.audit_operations.filter(row => row.operation_id===args.operationId && row.state==='succeeded').length,1);
  const restarted = site.workspace('restarted');
  restarted.bind(book.accountSetId);
  const recovered = success(await restarted.call(args));
  assert.deepEqual(recovered.projection,first.projection);
  assert.deepEqual(site.raw(recovered.localRef),site.raw(first.localRef));
  assert.equal(site.raw(recovered.localRef).planned.bindingAction,'append_confirm');
  assert.deepEqual(state(site.file),after);
  const directory = readdirSync(site.env.FINANCE_AUDIT_DIR).find(id => {
    const end = json(join(site.env.FINANCE_AUDIT_DIR,id,'end.json'));
    return end.nativeOperationId === args.operationId && end.metadata.importCommitFile;
  });
  assert.ok(directory);
  const resultPath = join(site.env.FINANCE_AUDIT_DIR,directory,'result.json');
  writeFileSync(resultPath,'{}');
  review(await restarted.call(args));
  assert.deepEqual(state(site.file),after);
});

test('追加到已完成批次的辅助附录按原操作区分本次写入和只读回放', async t => {
  const site = await fixture(t);
  execFileSync(process.execPath,[join(WORKBENCH,'scripts/local-auxiliary.mjs'),'install','--db',site.file,
    '--out',join(site.root,'aux-backup')],{cwd:site.root,env:site.env,windowsHide:true,stdio:'pipe'});
  const core = {source,batchId:'aux-batch',dryRun:false,payload:{account_set:meta,vouchers:[]}};
  success(await site.host.call({...core,operationId:'create-batch'}));
  const args = {...core,operationId:'add-appendix',auxiliaryAppendix:{version:1,requestId:'department',reason:'合成部门核算',
    entities:[{ref:'D',kind:'department',code:'D1',name:'合成财务部'}],entries:[],openings:[]}};
  for (const [operationId,status] of [['add-appendix','applied'],['repeat-appendix','replayed']]) {
    const request = {...args,operationId};
    const first = success(await site.host.call(request));
    assert.equal(first.projection.auxiliary.status,status);
    const committed = state(site.file);
    const replay = success(await site.host.call(request));
    assert.deepEqual(site.raw(replay.localRef),site.raw(first.localRef));
    assert.deepEqual(replay.projection,first.projection);
    assert.deepEqual(state(site.file),committed);
  }
  const db = new DatabaseSync(site.file,{readOnly:true});
  try {assert.equal(db.prepare('SELECT COUNT(*) n FROM aux_entities').get().n,1);}
  finally {db.close();}
});

test('旧 Web 原进程持有回执，重启工作台仍按既有 HTTP 合同返回', async t => {
  const site = await fixture(t);
  const args = {source, batchId:'legacy',dryRun:false,payload:{account_set:meta,vouchers:[]}};
  const route = '/agent/model-tools/'+tool, id = 'existing-http-import';
  let web = await startServer({root:site.root, env:site.env});
  try {
    // 旧工作台通过会计入口首次打开实际账库后，才具备其既有入账证明。
    const warm = await post(web,'/api/account-sets',{...meta,enterprise:source,profileId:'unknown-synthetic-profile'});
    assert.ok(warm.status >= 400);
    const first = await post(web,route,args,id);
    assert.equal(first.body.projection.status,'applied',JSON.stringify(first.body));
    assert.deepEqual((await post(web,route,args,id)).body.projection,first.body.projection);
  } finally {await web.close();}
  const before = state(site.file);
  web = await startServer({root:site.root, env:site.env});
  try {
    const old = await post(web,route,args,id);
    assert.equal(old.body.error.code,'audit_result_unavailable',JSON.stringify(old.body));
    assert.equal(old.body.applied,true);
    assert.equal(old.body.localRef,null);
    assert.deepEqual(state(site.file),before);
    const native = await post(web,'/api/import/incremental',args,'web-new-import-number');
    assert.equal(native.status,200);
    assert.equal(native.body.status,'idempotent_replay');
    assert.equal(native.body.created.openingBalancesApplied,0);
  } finally {await web.close();}
});
