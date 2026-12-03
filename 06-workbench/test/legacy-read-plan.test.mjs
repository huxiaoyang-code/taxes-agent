import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import ExcelJS from 'exceljs';
import {McpStdioClient} from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import {inspectLegacySource,pinLegacyReadPlan,readLegacyPathTexts} from '../server/legacy-read-plan.mjs';
import {readLocalSource} from '../server/source-read-file.mjs';
import {savePostingReview} from '../server/posting-evidence-guard.mjs';
import {parseCsv} from '../server/csv-rows.mjs';

const workbench = join(import.meta.dirname,'..');
const enterprise = {enterpriseKey:'SYNTHETIC-LEGACY-PLAN'};
const meta = {name:'旧账合成企业',start_period:'2026-03'};
function site(t,close) {
  const root = mkdtempSync(join(tmpdir(),'legacy-read-'));
  t.after(() => {
    close?.();
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  const originals = join(root,'原件');
  mkdirSync(originals);
  function file(name, bytes) {
    const path = join(originals,name);
    writeFileSync(path,bytes);
    return path;
  }
  async function pin(source, kind, columns, {table=1,headerRow=1}={}) {
    const readPlan = {kind,sourceSha256:readLocalSource(source).sha256,table,headerRow,columns};
    const input = file(randomUUID()+'.json',JSON.stringify(readPlan));
    const result = await pinLegacyReadPlan(source,input,{kind,root:originals});
    return {...result,input,readPlan};
  }
  return {root,originals,file,pin};
}
const hasCode = code => error => error?.code === code;

test('旧账原件封面的单位和期间约束明细，企业编号由实际导入范围再核验',async t => {
  const s = site(t), book = new ExcelJS.Workbook();
  const cover = book.addWorksheet('Sheet1');
  cover.mergeCells('A1:C1');
  cover.getCell('A1').value = '本工作簿金额单位：万元';
  cover.addRows([['企业编号',enterprise.enterpriseKey],['会计期间','2026-03']]);
  const data = book.addWorksheet('记账凭证');
  data.addRows([['期间','科目编码','借方','贷方'],['2026-03','1002',12.87,0],['2026-03','3001',0,12.87]]);
  const save = async () => s.file('合成旧账.xlsx',Buffer.from(await book.xlsx.writeBuffer()));
  const kind = 'legacy-vouchers',columns = {period:1,code:2,debit:3,credit:4};
  const pin = async () => s.pin(await save(),kind,columns,{table:2});
  await assert.rejects(pin,hasCode('source_read_plan_unit_unsupported'));
  cover.getCell('A1').value = '本工作簿金额单位：元';
  cover.getCell('B3').value = '2026-02';
  await assert.rejects(pin,hasCode('source_read_plan_period_conflict'));
  cover.getCell('B3').value = '2026-03';
  const {planPath} = await pin();
  const read = key => readLegacyPathTexts({paths:{vouchers:planPath}},{root:s.originals,scope:{enterpriseKey:key,accountSetId:1}});
  await assert.rejects(read('SYNTHETIC-OTHER'),hasCode('source_read_plan_owner_conflict'));
  assert.deepEqual(parseCsv((await read(enterprise.enterpriseKey)).vouchers).slice(1).map(row => row.slice(-2)),
    [['12.87','0'],['0','12.87']]);
  data.mergeCells('C2:D2');
  await assert.rejects(pin,hasCode('xlsx_structure_unsupported'));
});

test('CSV 位置与原行一致，陌生列可重排，固定计划重读原件并拒绝矛盾的字段和跨账套身份',async t => {
  const s = site(t);
  const raw = '私人合成标题\r\n\r\n会计条目,借方本位金额,贷方本位金额,企业编号,附注\r\n1002,82.47,0,SYNTHETIC-LEGACY-PLAN,"私有\r\n附言"\r\n3001,0,82.47,SYNTHETIC-LEGACY-PLAN,私有附言\r\n';
  const path = s.file('old.csv',raw), source = readLocalSource(path);
  const columns = {code:1,debit:2,credit:3}, kind = 'legacy-openings';
  const layout = await inspectLegacySource(source,{kind,offset:2,limit:3});
  assert.deepEqual(layout.rows.map(row => row.row),[3,4,6]);
  assert.doesNotMatch(JSON.stringify(layout),/私人|私有|合成标题|附言|会计条目|本位金额|1002|3001|82\.47|SYNTHETIC/u);
  const p = await s.pin(path,kind,columns,{headerRow:3});
  assert.equal((await pinLegacyReadPlan(path,p.input,{root:s.originals})).planPath,p.planPath);
  const receipt = execFileSync(process.execPath,['server/source-read.mjs','--kind',kind,'--source',path,'--plan',p.input,'--pin'],
    {cwd:workbench,encoding:'utf8',env:{...process.env,FINANCE_SOURCE_ROOT:s.originals},windowsHide:true});
  assert.deepEqual(JSON.parse(receipt),{kind,sourceSha256:source.sha256,planSha256:p.planSha256,planValidated:true});
  const args = {enterprise,paths:{openings:p.planPath}};
  const text = async input => (await readLegacyPathTexts(input,{root:s.originals})).openings;
  assert.deepEqual(parseCsv(await text(args)),[['code','debit','credit'],['1002','82.47','0'],['3001','0','82.47']]);
  await assert.rejects(text({...args,enterprise:{enterpriseKey:'OTHER'}}),hasCode('source_read_plan_owner_conflict'));
  await assert.rejects(text({...args,payload:{}}),hasCode('source_read_plan_input_conflict'));
  await assert.rejects(text({...args,paths:{vouchers:p.planPath}}),hasCode('source_read_plan_invalid'));
  for (const mapping of [{...columns,debit:3,credit:2},{...columns,code:4},{...columns,accountSetId:5}]) {
    await assert.rejects(inspectLegacySource(source,{kind,readPlan:{...p.readPlan,columns:mapping}}),
      error => /^source_read_plan_(?:field_conflict|columns_invalid)$/u.test(error.code));
  }
  for (const [extra,code] of [[{accountSetId:88},'source_read_plan_invalid'],[{skipRows:[4]},'source_read_plan_invalid'],
      [{headerRow:6},'source_read_plan_header_ambiguous']]) {
    await assert.rejects(inspectLegacySource(source,{kind,readPlan:{...p.readPlan,...extra}}),hasCode(code));
  }
  writeFileSync(path,raw.replaceAll('82.47','92.47'));
  await assert.rejects(text(args),hasCode('source_read_plan_source_changed'));
  writeFileSync(path,raw);
  writeFileSync(p.planPath,JSON.stringify({...p.readPlan,columns:{code:1,debit:3,credit:2}}));
  await assert.rejects(text(args),hasCode('source_read_plan_changed'));
  await assert.rejects(pinLegacyReadPlan(path,p.input,{root:s.originals}),hasCode('source_read_plan_changed'));
  unlinkSync(p.planPath);
  await assert.rejects(text(args),hasCode('source_read_file_unavailable'));
});

test('同一工作簿用工作表序号选择不同的旧账槽，来源表的公式、缩放金额及跳行得到拒绝',async t => {
  const s = site(t), book = new ExcelJS.Workbook();
  const first = book.addWorksheet('私有甲');
  first.addRow(['私有抬头']);
  first.addRow(['性质','起始','抬头']);
  first.addRow(['小规模纳税人','2026-03','合成账套 C']);
  const second = book.addWorksheet('私有乙');
  second.addRow(['合成凭证']);
  second.addRow(['记日','月度','会计条目','借方金额','贷方金额','记述']);
  second.addRow([new Date('2026-03-19T00:00:00Z'),'2026-03','1002',72.19,0,'合成摘要']);
  second.addRow([new Date('2026-03-19T00:00:00Z'),'2026-03','3001',0,72.19,'合成摘要']);
  book.addWorksheet('隐藏表',{state:'hidden'}).addRow(['不应入账']);
  const path = s.file('old.xlsx',Buffer.from(await book.xlsx.writeBuffer()));
  const metaPlan = await s.pin(path,'legacy-meta',{taxpayer_type:1,start_period:2,name:3},{headerRow:2});
  const columns = {date:1,period:2,code:3,debit:4,credit:5,summary:6};
  const plan = await s.pin(path,'legacy-vouchers',columns,{table:2,headerRow:2});
  const layout = await inspectLegacySource(readLocalSource(path),{kind:'legacy-vouchers',readPlan:plan.readPlan});
  assert.equal(layout.tableCount,3);
  assert.deepEqual(layout.unreadableTables,[{table:3,code:'xlsx_structure_unsupported'}]);
  assert.equal(layout.dataRows,2);
  assert.doesNotMatch(JSON.stringify(layout),/私有|记日|合成|72\.19|2026-03|1002/u);
  const texts = await readLegacyPathTexts({paths:{meta:metaPlan.planPath,vouchers:plan.planPath}},{root:s.originals});
  assert.deepEqual(parseCsv(texts.meta).slice(1),[['账套名称','合成账套 C'],['纳税人性质','小规模纳税人'],['启用期间','2026-03']]);
  assert.deepEqual(parseCsv(texts.vouchers)[1],['2026-03','2026-03-19','','','合成摘要','1002','72.19','0']);
  second.getCell('D3').numFmt = '0%';
  writeFileSync(path,Buffer.from(await book.xlsx.writeBuffer()));
  await assert.rejects(s.pin(path,'legacy-vouchers',columns,{table:2,headerRow:2}),hasCode('source_read_plan_cell_format_unsupported'));
  second.getCell('D3').numFmt = '0.00';
  second.getCell('D3').value = {formula:'1+2',result:3};
  writeFileSync(path,Buffer.from(await book.xlsx.writeBuffer()));
  await assert.rejects(s.pin(path,'legacy-vouchers',columns,{table:2,headerRow:2}),hasCode('xlsx_formula_unsupported'));
  await assert.rejects(s.pin(path,'legacy-vouchers',columns,{table:3,headerRow:1}),hasCode('xlsx_structure_unsupported'));
  assert.equal((await s.pin(path,'legacy-meta',{taxpayer_type:1,start_period:2,name:3},{headerRow:2})).kind,'legacy-meta');
  const dup = s.file('repeat.csv','科目编码,借方,贷方\n1002,20,0\n科目编码,借方,贷方\n3001,0,20\n');
  await assert.rejects(s.pin(dup,'legacy-openings',{code:1,debit:2,credit:3},{headerRow:3}),hasCode('source_read_plan_skipped_data'));
  for (const [header,code] of [['科目编码,格甲,格乙','source_read_plan_field_unproved'],
      ['科目编码,期末借方,期末贷方','source_read_plan_field_conflict'],['科目编码,借方(分),贷方(分)','source_read_plan_unit_unsupported']]) {
    const source = s.file('printed.csv',header+'\n1002,7,0\n3001,0,7\n');
    await assert.rejects(s.pin(source,'legacy-openings',{code:1,debit:2,credit:3}),hasCode(code));
  }
  const twoCodes = s.file('ids.csv','唯一标识,关联标识,借方,贷方\n1002,1122,9,0\n3001,2221,0,9\n');
  await assert.rejects(s.pin(twoCodes,'legacy-openings',{code:1,debit:3,credit:4}),hasCode('source_read_plan_field_unproved'));
});

test('旧账及增量的正常 stdio 在预检、正式和重试时核验同一原件，余额和获准凭证入既有 SQLite',async t => {
  let db;
  const s = site(t,()=>db?.close()), data = join(s.root,'数据库'), workspace = join(s.root,'宿主');
  mkdirSync(data);
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:FINANCE_|WORKBENCH_|PORT$|HOST$|NODE_OPTIONS$)/iu.test(name)));
  const env = {...cleanEnv,WORKBENCH_DATA_DIR:data,TEMP:s.root,TMP:s.root};
  const run = (args,cwd=workbench) => execFileSync(process.execPath,args,{cwd,env,windowsHide:true,stdio:'pipe'});
  run(['--input-type=module','-e',"const {db}=await import('./server/db.mjs'); db.close();"]);
  const file = join(data,'workbench.db');
  const probe = createServer();
  probe.listen(0,'127.0.0.1');
  await once(probe,'listening');
  const base = 'http://127.0.0.1:'+probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  run(['scripts/finance-host-config.mjs','--host','claude-code','--node',process.execPath,'--model-backend','builtin',
    '--api-base',base,'--database',file,'--source-root',s.originals,'--out',workspace]);
  const config = JSON.parse(readFileSync(join(workspace,'.mcp.json'))).mcpServers.finance;
  const removed = Object.fromEntries(Object.keys(process.env).filter(name=>!(name in cleanEnv)).map(name=>[name,undefined]));
  const open = async () => {
    const client = new McpStdioClient(config.args[0],{cwd:workspace,env:{...removed,...env,...config.env}}).start();
    try { assert.equal((await client.initialize()).result.protocolVersion,'2025-06-18'); return client; }
    catch (error) { await client.close(); throw error; }
  };
  db = new DatabaseSync(file,{readOnly:true});
  const n = table => db.prepare('SELECT count(*) n FROM '+table).get().n;
  const metaFile = s.file('meta.csv','本机合成资料\n原值,属性\n旧账合成企业,账套名称\n2026-03,启用期间\n');
  const accountFile = s.file('accounts.csv','科目清单\n借贷标志,归类,旧号,旧名\n借,资产,100299,合成明细\n');
  const metaInput = await s.pin(metaFile,'legacy-meta',{key:2,value:1},{headerRow:2});
  const accounts = await s.pin(accountFile,'legacy-accounts',{code:3,name:4,category:2,direction:1},{headerRow:2});
  let client = await open();
  try {
    const args = {enterprise,paths:{meta:metaInput.planPath,accounts:accounts.planPath}};
    const preview = await client.call('legacy_book_import',args);
    assert.equal(preview.structured?.projection?.validationOk,true,preview.text);
    assert.equal(n('account_sets'),0);
    const created = await client.call('legacy_book_import',{...args,dryRun:false});
    assert.equal(created.structured.accountSetId,1,created.text);
    assert.equal(db.prepare('SELECT name FROM accounts WHERE account_set_id=1 AND code=?').get('100299').name,'合成明细');
  } finally { await client.close(); }
  run([join(workspace,'start-business-session.mjs'),'--account-set-id','1','--period','2026-03','--prepare-only'],workspace);
  client = await open();
  try {
    const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('不输出的余额工作表');
    sheet.addRow(['旧账报表']);
    sheet.addRow(['企业编号','账套ID','贷栏','科目代码','借栏']);
    sheet.addRow([enterprise.enterpriseKey,1,0,'100299',137.59]);
    sheet.addRow([enterprise.enterpriseKey,1,137.59,'3001',0]);
    const original = Buffer.from(await book.xlsx.writeBuffer()), path = s.file('openings.xlsx',original);
    const {planPath} = await s.pin(path,'legacy-openings',{code:4,debit:5,credit:3},{headerRow:2});
    const args = {source:{...enterprise,system:'合成来源'},batchId:'opening',mode:'append',accountSetId:1,
      meta,confirmNewBinding:true,paths:{openings:planPath}};
    const name = 'book_import_incremental';
    const raw = s.file('原列期初.csv','科目编码,借方,贷方,金额单位,企业编号\n100299,137.59,0,万元,'+enterprise.enterpriseKey+'\n3001,0,137.59,万元,'+enterprise.enterpriseKey+'\n');
    for (const dryRun of [true,false]) {
      const denied = await client.call(name,{...args,dryRun,batchId:'wrong-unit',paths:{openings:raw}});
      assert.match(denied.text,/source_read_plan_unit_unsupported/u);
      assert.equal(n('opening_balances'),0);
      assert.equal(n('import_batches'),0);
    }
    const preview = await client.call(name,args);
    assert.equal(preview.structured?.projection?.status,'preview',preview.text);
    assert.equal(n('opening_balances'),0);
    const commit = {...args,dryRun:false};
    writeFileSync(path,Buffer.concat([original,Buffer.from('changed')]));
    assert.match((await client.call(name,commit)).text,/source_read_plan_source_changed/u);
    assert.equal(n('import_batches'),0);
    writeFileSync(path,original);
    const badAmount = s.file('bad.csv','票目,借方,贷方\n100299,private_bad_money,0\n3001,0,10\n');
    const bad = await s.pin(badAmount,'legacy-openings',{code:1,debit:2,credit:3});
    const rejected = await client.call(name,{...commit,batchId:'bad',paths:{openings:bad.planPath}});
    assert.equal(rejected.structured?.error?.code,'import_validation_failed',rejected.text);
    assert.doesNotMatch(rejected.text,/private_bad_money/u);
    assert.equal(n('opening_balances'),0);
    assert.match((await client.call(name,{...commit,source:{...args.source,enterpriseKey:'OTHER'}})).text,/finance_memory_session_conflict/u);
    const applied = await client.call(name,commit);
    assert.equal(applied.structured?.projection?.openingBalancesApplied,2,applied.text);
    const replay = await client.call(name,commit);
    assert.equal(replay.structured?.projection?.status,'idempotent_replay',replay.text);
    assert.deepEqual(db.prepare('SELECT code,debit,credit FROM opening_balances ORDER BY code').all().map(Object.values),
      [['100299',137.59,0],['3001',0,137.59]]);
    const entries = s.file('vouchers.csv','账户栏,会计期间,借栏,右侧,凭证日期,说明\n100299,2026-03,12.87,0,2026-03-19,合成业务\n3001,2026-03,0,12.87,2026-03-19,合成业务\n');
    const vouchers = await s.pin(entries,'legacy-vouchers',{code:1,period:2,debit:3,credit:4,date:5,summary:6});
    const voucherArgs = {...args,paths:{vouchers:vouchers.planPath},batchId:'voucher'};
    const planned = await client.call(name,voucherArgs);
    assert.equal(planned.structured?.projection?.plannedVouchers,1,planned.text);
    const operationId = randomUUID();
    const pending = await client.call(name,{...voucherArgs,dryRun:false,operationId});
    assert.equal(pending.isError,true,pending.text);
    assert.equal(n('vouchers'),0);
    const attempts = join(data,'posting-attempts');
    const attempt = readdirSync(attempts).find(id => /^[a-f0-9-]{36}$/u.test(id) &&
      JSON.parse(readFileSync(join(attempts,id,'result.json'))).operationId === operationId);
    assert.ok(attempt);
    const {approvedOperationId} = savePostingReview(db,1,attempt,{operator:'合成审核员',reason:'核对合成凭证'},'确认 '+attempt);
    const approved = await client.call(name,{...voucherArgs,dryRun:false,operationId:approvedOperationId});
    assert.equal(approved.structured?.projection?.vouchersCreated,1,approved.text);
    assert.deepEqual(db.prepare('SELECT code,debit,credit FROM voucher_entries ORDER BY line_no').all().map(Object.values),
      [['100299',12.87,0],['3001',0,12.87]]);
    assert.equal(db.prepare('SELECT status FROM vouchers').get().status,'posted');
    const retry = await client.call(name,{...voucherArgs,dryRun:false,operationId:approvedOperationId});
    assert.equal(retry.isError,false,retry.text);
    assert.equal(n('vouchers'),1);
    assert.equal(n('voucher_entries'),2);
    assert.equal(n('import_batches'),2);
  } finally { await client.close(); }
});
