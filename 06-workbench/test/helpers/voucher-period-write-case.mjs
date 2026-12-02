import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {McpStdioClient} from '../../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import {syntheticVoucherEvidence} from './synthetic-posting-evidence.mjs';

const period = '2026-01';
export const voucherPeriodTools = [
  'voucher_create','voucher_post','voucher_unpost','voucher_delete',
  'period_set_status','depreciation_run','carry_forward_profit',
];
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

async function webJson(web, path, method = 'GET', body) {
  const res = await fetch(web.base + path, {method, headers:{'content-type':'application/json'},
    ...(body === undefined ? {} : {body:JSON.stringify(body)})});
  return {status:res.status, body:await res.json()};
}

export function writeFixtureOptions(root) {
  const source = join(root,'originals'), trace = join(root,'requests.log'), refs = join(root,'host-refs.jsonl'), observer = join(root,'observe.mjs');
  mkdirSync(source);
  writeFileSync(observer, `import {channel} from 'node:diagnostics_channel';
    import {appendFileSync} from 'node:fs';
    import {computeLocalReference,readLocalReference} from ${JSON.stringify(new URL('../../server/finance-model-entry.mjs',import.meta.url).href)};
    for (const event of ['undici:request:create','http.client.request.start']) {
      channel(event).subscribe(({request}) => appendFileSync(
        process.env.WRITE_TEST_TRACE, request.path + '\\n'));
    }
    const response=(fn,input)=>{try{return {status:200,body:fn(input)}}catch(error){return {status:400,body:{error:error.code}}}};
    const write=process.stdout.write;
    process.stdout.write=function(chunk,...args) {
      const value=JSON.parse(String(chunk)).result?.structuredContent;
      if(value?.localRef) {
        const binding={ref:value.localRef,accountSetId:value.accountSetId,operation:value.operation};
        const raw=response(readLocalReference,binding);
        const local=[
          {key:'sum',...response(computeLocalReference,{...binding,op:'sum',path:'entries.[].debit'})},
          {key:'foreign',...response(readLocalReference,{...binding,accountSetId:Number(process.env.WRITE_TEST_OTHER)})},
          {key:'operation',...response(readLocalReference,{...binding,operation:'voucher_delete'})},
          {key:'channel',...response(readLocalReference,{...binding,channel:'local_ui'})},
        ];
        appendFileSync(process.env.WRITE_TEST_REFS,JSON.stringify({ref:binding.ref,raw,local})+'\\n');
      }
      return write.call(this,chunk,...args);
    };`);
  const voucher = {period,voucher_date:'2026-01-12',summary:'合成往来',entries:[{code:'1002',debit:27.5},{code:'1001',credit:27.5}]};
  const sales = {period,voucher_date:'2026-01-20',summary:'合成销售',status:'posted',entries:[{code:'1002',debit:260},{code:'5001',credit:260}]};
  return {source,trace,refs,observer,voucher,proof:syntheticVoucherEvidence(voucher,source).businessEvidence,
    sales:syntheticVoucherEvidence(sales,source)};
}

export function localEnv(root, dir, source, extra = {}) {
  const env = {...process.env};
  for (const key of Object.keys(env)) if (/^(FINANCE_|WORKBENCH_|STEP0_|NODE_OPTIONS$|HOST$|PORT$)/i.test(key)) delete env[key];
  return {...env, HOST:'127.0.0.1', PORT:'0', TEMP:root, TMP:root, TMPDIR:root,
    WORKBENCH_DATA_DIR:dir, FINANCE_DATABASE_PATH:join(dir,'workbench.db'), FINANCE_SOURCE_ROOT:source,
    FINANCE_AUDIT_DIR:join(dir,'calls'), ...extra};
}

export async function startVoucherWeb(repo, root, env) {
  const {startServer} = await import(pathToFileURL(join(repo,'06-workbench/test/local-audit-http.test.mjs')).href);
  return startServer({root,env});
}

export async function seedVoucherBooks(web) {
  const accounts = [];
  for (const key of ['OTHER','OWNER']) {
    const result = await webJson(web,'/api/account-sets','POST',{name:'合成凭证'+key,start_period:period,
      enterprise:{enterpriseKey:'SYNTHETIC-VOUCHER-PERIOD-'+key},profileId:'small-2011-basic-v1'});
    assert.equal(result.status,201,JSON.stringify(result.body));
    accounts.push(result.body.id);
  }
  const [other,owner] = accounts;
  const opening = await webJson(web,'/api/account-sets/'+owner+'/opening-balances','PUT',{items:[
    {code:'1601',debit:1200},{code:'3001',credit:1200},
  ]});
  assert.equal(opening.status,200,JSON.stringify(opening.body));
  const card = await webJson(web,'/api/account-sets/'+owner+'/assets','POST',{kind:'fixed',name:'合成设备',original_cost:1200,
    residual_rate:0,useful_life_months:12,start_period:period,acquired_period:period});
  assert.equal(card.status,201,JSON.stringify(card.body));
  const draft = await webJson(web,'/api/account-sets/'+other+'/vouchers','POST',{period,voucher_date:'2026-01-04',
    status:'draft',entries:[{code:'1002',debit:8},{code:'1001',credit:8}]});
  assert.equal(draft.status,201,JSON.stringify(draft.body));
  return {owner,other,foreignVoucher:draft.body.id,assetId:card.body.id};
}

export function connectVoucherHost({repo, root, env, web, books, options, workspace, builtin}) {
  const args = [join(repo,'06-workbench/scripts/finance-host-config.mjs'),'--host','claude-code','--node',process.execPath,
    '--database',env.FINANCE_DATABASE_PATH,'--api-base',web.base,'--source-root',options.source,
    '--audit-dir',env.FINANCE_AUDIT_DIR,'--out',workspace];
  if (builtin) args.push('--model-backend','builtin');
  execFileSync(process.execPath,args,{cwd:root,env,windowsHide:true});
  execFileSync(process.execPath,[join(workspace,'start-business-session.mjs'),'--account-set-id',String(books.owner),
    '--period',period,'--prepare-only'],{cwd:workspace,env,windowsHide:true});
  const config = readJson(join(workspace,'.mcp.json')).mcpServers.finance;
  const isolated = {...env,...config.env, WRITE_TEST_TRACE:options.trace, WRITE_TEST_REFS:options.refs, WRITE_TEST_OTHER:String(books.other)};
  // stdio 客户端会合并父环境，显式去掉未选用的业务配置。
  for (const key of Object.keys(process.env)) if (!(key in isolated)) isolated[key] = undefined;
  isolated.NODE_OPTIONS = [env.NODE_OPTIONS,'--import='+pathToFileURL(options.observer).href].filter(Boolean).join(' ');
  writeFileSync(options.trace,'');
  writeFileSync(options.refs,'');
  return new McpStdioClient(config.args[0],{cwd:workspace,env:isolated,timeoutMs:30000}).start();
}

function readDb(file, run) {
  const db = new DatabaseSync(file,{readOnly:true});
  try { db.exec('BEGIN'); return run(db); }
  finally { db.close(); }
}

export async function observeVoucherPeriod({client,web,env,books,options,record = () => {}}) {
  const {owner,other,foreignVoucher,assetId} = books, items = [], local = [];
  const vouchersPath = '/api/account-sets/'+owner+'/vouchers';
  const initialized = await client.initialize('synthetic-voucher-period');
  assert.equal(initialized.result.protocolVersion,'2025-06-18');
  const listed = await client.rpc('tools/list');
  for (const name of voucherPeriodTools) assert.ok(listed.result.tools.some(tool => tool.name === name),name);
  const dbFile = env.FINANCE_DATABASE_PATH;
  async function call(label,name,parameters,operation = label) {
    const args = {accountSetId:owner,...parameters,operationId:'synthetic-vp-'+operation};
    const before = readFileSync(options.trace).length;
    const wire = await client.rpc('tools/call',{name,arguments:args});
    const requests = readFileSync(options.trace).subarray(before).toString().split(/\r?\n/).filter(Boolean);
    assert.ok(wire.result,JSON.stringify(wire));
    const result = wire.result.structuredContent;
    assert.deepEqual(JSON.parse(wire.result.content[0].text),result);
    const callId = wire.result._meta.financeCall.callId;
    const journal = readJson(join(env.FINANCE_AUDIT_DIR,callId,'end.json'));
    const operations = readDb(dbFile,db=>db.prepare(`SELECT o.*,e.outcome,e.result_code,e.account_set_id,e.voucher_id,e.period
      FROM audit_operations o LEFT JOIN audit_events e ON e.event_id=o.terminal_event_id
      WHERE o.operation_id=? ORDER BY o.attempt`).all(args.operationId));
    const webReceipt = result.localRef ? await webJson(web,'/api/finance-output/read','POST',
      {ref:result.localRef,accountSetId:owner,operation:result.operation}) : null;
    const host = result.localRef && readFileSync(options.refs,'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse)
      .find(row=>row.ref===result.localRef);
    const receipt = host?.raw.status === 200 ? host.raw : webReceipt;
    const item = {label,name,args,wire,requests,journal,operations,receipt,webReceipt,host};
    items.push(item);
    await record(item);
    return result;
  }
  const failCode = result => typeof result.error === 'string' ? result.error : result.error?.code;
  const ok = result => { assert.equal(result.ok,true,JSON.stringify(result)); assert.equal(result.applied,true); return result; };
  const byId = async (id,status) => {
    const response = await webJson(web,vouchersPath+'/'+id);
    assert.equal(response.status,200,JSON.stringify(response.body));
    assert.equal(response.body.status,status);
    assert.equal(response.body.account_set_id,owner);
    return response.body;
  };
  const {voucher,proof,sales} = options, draft = {...voucher,status:'draft'};
  const created = ok(await call('create','voucher_create',draft));
  const id = created.projection.voucherId, selected = {voucherId:id};
  assert.equal(created.projection.totalDebit,27.5);
  assert.equal((await byId(id,'draft')).entries[0].debit,27.5);
  const replay = ok(await call('replay-create','voucher_create',draft,'create'));
  assert.deepEqual(replay.projection,created.projection);
  assert.equal(items.at(-1).operations.length,1);
  assert.equal(failCode(await call('close-draft','period_set_status',{period,status:'closed'})),'period_has_draft_vouchers');
  const otherSelection = await call('foreign-account','voucher_unpost',{accountSetId:other,voucherId:foreignVoucher});
  assert.equal(failCode(otherSelection),'finance_memory_session_conflict');
  assert.equal(failCode(await call('foreign-voucher','voucher_delete',{voucherId:foreignVoucher})),'finance_memory_session_conflict');
  const unreviewed = await call('post-missing','voucher_post',selected);
  assert.equal(unreviewed.nextAction,'human_review',JSON.stringify(unreviewed));
  assert.equal(unreviewed.applied,false);
  await byId(id,'draft');
  ok(await call('post','voucher_post',{...selected,businessEvidence:proof}));
  await byId(id,'posted');
  ok(await call('unpost','voucher_unpost',selected));
  await byId(id,'draft');
  ok(await call('delete','voucher_delete',selected));
  const removed = await webJson(web,vouchersPath+'/'+id);
  assert.equal(removed.body.error,'voucher_not_found');
  const sale = ok(await call('sales','voucher_create',sales));
  await byId(sale.projection.voucherId,'posted');
  const dep = ok(await call('depreciate','depreciation_run',{period}));
  assert.equal(dep.projection.totalAmount,100);
  const carry = ok(await call('carry','carry_forward_profit',{period}));
  assert.equal(carry.projection.profit,160);
  const closed = ok(await call('close','period_set_status',{period,status:'closed'}));
  assert.equal(closed.projection.status,'closed');
  assert.equal(failCode(await call('locked','depreciation_run',{period})),'period_closed');
  assert.equal(failCode(await call('locked-voucher','voucher_create',draft)),'period_closed');
  const saved = readDb(dbFile,db=>({
    vouchers:db.prepare('SELECT id,kind,status FROM vouchers WHERE account_set_id=? ORDER BY id').all(owner),
    runs:db.prepare('SELECT asset_id,amount,voucher_id FROM asset_depreciation_runs WHERE account_set_id=? AND period=?').all(owner,period),
    periods:db.prepare('SELECT account_set_id,status FROM periods WHERE period=? ORDER BY account_set_id').all(period),
    foreign:db.prepare('SELECT id,status FROM vouchers WHERE account_set_id=?').all(other),
  }));
  assert.deepEqual(saved.vouchers.map(row=>row.id),[sale.projection.voucherId,dep.projection.voucherId,carry.projection.voucherId]);
  assert.ok(saved.vouchers.every(row=>row.status==='posted'));
  assert.deepEqual({...saved.runs[0]},{asset_id:assetId,amount:100,voucher_id:dep.projection.voucherId});
  assert.equal(saved.runs.length,1);
  assert.deepEqual(saved.periods.map(row=>[row.account_set_id,row.status]),[[other,'open'],[owner,'closed']]);
  assert.deepEqual(saved.foreign.map(row=>[row.id,row.status]),[[foreignVoucher,'draft']]);
  for (const [key,path,body] of [
    ['sum','compute',{op:'sum',path:'entries.[].debit'}],
    ['foreign','read',{accountSetId:other}],
    ['operation','read',{operation:'voucher_delete'}],
    ['channel','read',{channel:'local_ui'}],
  ]) {
    local.push({key,...await webJson(web,'/api/finance-output/'+path,'POST',
      {ref:created.localRef,accountSetId:owner,operation:created.operation,...body})});
  }
  return {initialized,items,local:items[0].host?.raw.status === 200 ? items[0].host.local : local,saved};
}

export async function readRestartedVoucherRef(web, item) {
  const model = item.wire.result.structuredContent;
  return webJson(web,'/api/finance-output/read','POST',{ref:model.localRef,accountSetId:model.accountSetId,operation:model.operation});
}

export async function readCommittedVoucherRecords(web, dbFile, books, items) {
  const records = [];
  const collection = '/api/account-sets/'+books.owner;
  for (const item of items.filter(item=>item.receipt)) {
    const model = item.wire.result.structuredContent;
    const operation = readDb(dbFile, db => db.prepare(
      'SELECT receipt_json FROM audit_operations WHERE operation_id=? AND attempt=1 AND state=?'
    ).get(item.args.operationId,'succeeded'));
    assert.equal(operation.receipt_json,item.operations[0].receipt_json);
    const receipt = JSON.parse(operation.receipt_json);
    const id = receipt.resultRefs.find(ref=>ref.type==='voucher')?.id;
    const read = id ? await webJson(web,collection+'/vouchers/'+id) : await webJson(web,collection+'/periods');
    if (id && id === items[0].wire.result.structuredContent.projection.voucherId) {
      // 这张凭证先过账、再反过账和删除。每个历史操作仍有独立的提交回执。
      assert.equal(read.body.error,'voucher_not_found');
    } else if (id) {
      assert.equal(read.status,200);
      assert.equal(read.body.account_set_id,books.owner);
      assert.equal(read.body.status,'posted');
      const original = item.receipt.body.value.voucher ?? item.receipt.body.value;
      assert.deepEqual(read.body.entries,original.entries);
      assert.equal(read.body.total_debit,original.total_debit);
      assert.equal(read.body.total_credit,original.total_credit);
    } else {
      assert.equal(model.operation,'period_set_status');
      assert.ok(read.body.some(row=>row.period===period && row.status==='closed'));
    }
    records.push({label:item.label,operationId:item.args.operationId,receipt,web:read});
  }
  return records;
}
