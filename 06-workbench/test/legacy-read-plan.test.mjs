import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import ExcelJS from 'exceljs';
import {McpStdioClient} from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import {inspectLegacySource,pinLegacyReadPlan,readLegacyPathTexts} from '../server/legacy-read-plan.mjs';
import {readLocalSource} from '../server/source-read-file.mjs';
import {startServer} from './local-audit-http.test.mjs';
import {parseCsv} from '../server/csv-rows.mjs';

const workbench = join(import.meta.dirname,'..');
const enterprise = {enterpriseKey:'SYNTHETIC-LEGACY-PLAN'};
const meta = {name:'旧账合成企业',start_period:'2026-03'};
function site(t) {
  const root = mkdtempSync(join(tmpdir(),'legacy-read-'));
  t.after(() => {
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

test('本机能核对并固定旧账位置计划，宿主旧导入入口拒绝将计划写入账库',async t => {
  const s = site(t);
  const raw = s.file('期初.csv','科目编码,借方,贷方\n1002,81.27,0\n3001,0,81.27\n');
  const plan = await s.pin(raw,'legacy-openings',{code:1,debit:2,credit:3});
  const cli = execFileSync(process.execPath,['server/source-read.mjs','--kind','legacy-openings','--source',raw,
    '--plan',plan.input,'--pin'],{cwd:workbench,encoding:'utf8',env:{...process.env,FINANCE_SOURCE_ROOT:s.originals}});
  assert.equal(JSON.parse(cli).planSha256,plan.planSha256);
  const data=join(s.root,'data'), trace=s.file('出站记录.txt','');
  mkdirSync(data);
  const clean=Object.fromEntries(Object.entries(process.env).map(([key,value]) =>
    [key,/^(?:FINANCE_|WORKBENCH_|PORT$|HOST$|NODE_OPTIONS$)/iu.test(key) ? undefined : value]));
  const env={...clean,HOST:'127.0.0.1',PORT:'0',TEMP:s.root,TMP:s.root,WORKBENCH_DATA_DIR:data,
    FINANCE_DATABASE_PATH:join(data,'workbench.db'),FINANCE_SOURCE_ROOT:s.originals,FINANCE_AUDIT_DIR:join(s.root,'audit')};
  const web=await startServer({root:s.root,env});
  const db=new DatabaseSync(env.FINANCE_DATABASE_PATH,{readOnly:true});
  const observer=s.file('观察出站.cjs',`const {channel}=require('node:diagnostics_channel');
    const {appendFileSync}=require('node:fs');
    for(const name of ['undici:request:create','http.client.request.start'])
      channel(name).subscribe(({request})=>appendFileSync(process.env.PLAN_TEST_TRACE,request.path+'\\n'));`);
  const client=new McpStdioClient(join(workbench,'../05-reconstruction/codex/mcp/finance-mcp/server.mjs'),{
    cwd:s.root,env:{...env,FINANCE_MCP_PROFILE:'direct',FINANCE_API_BASE:web.base,
      PLAN_TEST_TRACE:trace,NODE_OPTIONS:'--require '+JSON.stringify(observer.replaceAll('\\','/'))}}).start();
  try {
    await client.initialize();
    const totals=()=>['account_sets','opening_balances','import_batches','vouchers'].map(table =>
      db.prepare('SELECT count(*) AS n FROM '+table).get().n);
    const before=totals();
    const paths={openings:plan.planPath};
    for(const dryRun of [true,false]){
      for(const [name,args] of [['legacy_book_import',{enterprise,meta,paths}],
        ['book_import_incremental',{source:{...enterprise,system:'合成来源'},batchId:'split',meta,paths}]]){
        const result=await client.call(name,{...args,dryRun,operationId:randomUUID()});
        assert.equal(result.isError,true,result.text);
        assert.equal(result.structured.error,'source_read_plan_import_unavailable',result.text);
      }
    }
    assert.equal(readFileSync(trace,'utf8'),'');
    assert.deepEqual(totals(),before);
  } finally {
    await client.close();
    db.close();
    await web.close();
  }
});
