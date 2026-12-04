import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { extractBankStatement, inspectBankSource, verifyMappedBankCsv } from '../server/bank-statement-source.mjs';
import { sourceReadDigest } from '../server/source-read-plan.mjs';
import { statementAccountDigest } from '../server/bank-statement-account.mjs';
import { preflightMaterials } from '../server/offline-materials.mjs';
import { sourceText } from '../server/offline-material-adapters.mjs';

const own = '008651760438', other = '006734290152', period = '2026-01';
const asSource = (bytes,extension) => ({bytes,extension,sha256:sourceReadDigest(bytes)});
const cli = fileURLToPath(new URL('../server/source-read.mjs',import.meta.url));
const columns = {date:1,debit:2,credit:3,refId:4};
const sourcePlan = (source,headerRow,extra={}) => ({kind:'bank',sourceSha256:source.sha256,table:1,headerRow,columns,...extra});

test('银行账前资料按同一份 CSV 或 XLSX 坐标预检，对照原列配置和不授予入账的回执',async t => {
  const dir=mkdtempSync(join(tmpdir(),'bank-material-plan-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const scope={enterpriseKey:'SAMPLE-MAT',accountSetId:'BOOK',period:'2026-Q1',currency:'CNY',unit:'yuan'};
  const headings=['银行注记','收支','发生时点','金额','余额','流水号'];
  const values=['本地私有摘要','付','2026-01-18','81.27','394.02','EXAMPLE-001'];
  const originalColumns={summary:1,direction:2,date:3,amount:4,balance:5,refId:6};
  const config={ownerEnterpriseKey:scope.enterpriseKey,bankAccountId:'BANK1',dateFormat:'YYYY-MM-DD',amountMode:'amount_direction',
    currency:'CNY',negativeAmount:'reject',directionLabels:{inflow:['收'],outflow:['付']}};
  for (const format of ['csv','xlsx']) {
    const original='source.'+format, file=join(dir,original);
    const book=new ExcelJS.Workbook(),sheet=book.addWorksheet('本地私有表名');
    sheet.addRow(headings);sheet.addRow(values);
    const bytes=format==='csv'?Buffer.from([headings,values].map(row=>row.join(',')).join('\n')):Buffer.from(await book.xlsx.writeBuffer());
    writeFileSync(file,bytes);
    const sourceArgs=[cli,'--kind','bank-material','--source',file];
    const read=spawnSync(process.execPath,sourceArgs,{encoding:'utf8'});
    assert.equal(read.status,0,read.stderr);
    assert.doesNotMatch(read.stdout,/81\.27|本地私有|EXAMPLE-001/u);
    const readPlan={kind:'bank-material',sourceSha256:JSON.parse(read.stdout).sourceSha256,table:1,headerRow:1,columns:originalColumns};
    const mapping={format:'bank-'+format+'-v1',...config,readPlan};
    const material={kind:'bank_'+format,scope,sourceId:'stmt',path:original,mapping};
    const input=join(dir,'settings-'+format+'.json'),output=join(dir,'result-'+format+'.json'),unused=join(dir,'unused-db');
    writeFileSync(input,JSON.stringify({scope,sources:[material]}));
    const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-materials.mjs',import.meta.url)),
      '--config',input,'--output',output],{encoding:'utf8',env:{...process.env,WORKBENCH_DATA_DIR:unused}});
    assert.equal(result.status,0,result.stdout+result.stderr);
    const report=JSON.parse(readFileSync(output,'utf8'));
    assert.equal(report.authorizesExecution,false);
    assert.equal(existsSync(unused),false);
    const oldMap={format:mapping.format,...config,columns:Object.fromEntries(Object.entries(originalColumns).map(([k,c])=>[k,headings[c-1]])),
      ...(format==='xlsx'&&{sheet:'本地私有表名',headerRow:1})};
    const inputSource={kind:material.kind,sourceId:'stmt',scope,fileSha256:sourceReadDigest(bytes),text:sourceText(material.kind,bytes)};
    const preflight=m=>preflightMaterials({scope,sources:[{...inputSource,mapping:m}]});
    const old=preflight(oldMap);
    assert.equal(old.ok,true,JSON.stringify(old.errors));
    assert.deepEqual(report.records[0].data,old.records[0].data);
    assert.deepEqual(report.records[0].location,old.records[0].location);
    assert.deepEqual([report.records[0].data.amount,report.records[0].data.direction],['81.27','outflow']);
    const swapped=preflight({...mapping,readPlan:{...readPlan,columns:{...originalColumns,amount:5,balance:4}}});
    assert.deepEqual(swapped.records,[]);
    assert.equal(swapped.errors[0].code,'source_read_plan_field_conflict');
    assert.equal(preflight({...mapping,ownerEnterpriseKey:'OTHER'}).errors[0].code,'bank_owner_or_currency_mismatch');
  }
});

test('原值在标签左侧，完整、遮挡、空栏从同一张原件取证，选错顺序不能覆盖',async () => {
  for (const printed of [own,'****0438','']) {
    const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('本地秘密户名');
    for (const cells of ['B1:C1','D1:E1','F1:G1','H1:I1','D2:E2','F2:G2','H2:I2','J2:K2']) sheet.mergeCells(cells);
    for (const [at,value] of Object.entries({B1:printed,D1:'本方账号',F1:'样本公司',H1:'户名',
      D2:other,F2:'对方账号',H2:'123456789012',J2:'客户编号',A3:'金额单位：元'})) sheet.getCell(at).value = value;
    sheet.getRow(4).values = ['日期','收入','支出','流水号'];
    sheet.getRow(5).values = ['2026-01-09','81.27','','KEEP-PRIVATE'];
    const source = asSource(Buffer.from(await book.xlsx.writeBuffer()),'.xlsx');
    const pairs = [{table:1,row:1,order:'value-label'},{table:1,row:2,order:'value-label'}];
    const readPlan = sourcePlan(source,4,{pairs});
    const layout = await inspectBankSource(source,{readPlan});
    assert.equal(layout.planValidated,true);
    assert.doesNotMatch(JSON.stringify(layout),/008651760438|006734290152|样本公司|本地秘密|81\.27|KEEP-PRIVATE/);
    const result = await extractBankStatement(source,{period,readPlan});
    assert.deepEqual(result.statement.accountNumbers?.map(a=>a.digest) ?? [],printed===own ? [statementAccountDigest(own)] : []);
    assert.deepEqual(result.errors.map(e=>e.code),printed.startsWith('*') ? ['statement_bank_account_unverified'] : []);
    await assert.rejects(inspectBankSource(source,{readPlan:{...readPlan,pairs:[{table:1,row:1,order:'label-value'}]}}),
      {code:'source_read_plan_field_conflict'});
  }
});

test('CSV 的同一份位置计划走脱敏命令、核验和逐行映射，保留前置声明及多行物理位置',async t => {
  const dir = mkdtempSync(join(tmpdir(),'bank-source-plan-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const bytes = Buffer.from('本方账号,'+own+'\r\n金额单位,人民币元\r\n对方账号,'+other+
    '\r\n过账时点,收入,减少额,流水号,摘要\r\n2026-01-08,81.27,,XYZ-01,"机密\r\n摘要"\r\n2026-01-09,,9.52,XYZ-02,机密');
  const source = asSource(bytes,'.csv'), file = join(dir,'机密公司.csv'), planFile = join(dir,'plan.json');
  writeFileSync(file,bytes);
  const readPlan = sourcePlan(source,4,{columns:{...columns,summary:5}});
  writeFileSync(planFile,JSON.stringify(readPlan));
  const run = (...args) => spawnSync(process.execPath,[cli,'--kind','bank','--source',file,...args],{encoding:'utf8'});
  const receipt = run('--plan',planFile,'--offset','3','--limit','1');
  assert.equal(receipt.status,0,receipt.stderr);
  assert.doesNotMatch(receipt.stdout,/008651760438|006734290152|81\.27|XYZ-01|机密/);
  assert.deepEqual(JSON.parse(receipt.stdout).rows.map(r=>r.row),[4]);
  const payload = await extractBankStatement(source,{period,readPlan});
  assert.deepEqual(payload.errors,[]);
  assert.deepEqual(payload.statement.locations.map(l=>l.row),[5,7]);
  assert.match(payload.csvText,/outflow","9\.52"/);
  await assert.rejects(extractBankStatement(source,{period,readPlan:{...readPlan,columns:{...columns,debit:3,credit:2,summary:5}}}),{code:'source_read_plan_field_conflict'});
  await assert.rejects(extractBankStatement(source,{period,readPlan:{...readPlan,amount:'999'}}),{code:'source_read_plan_invalid'});
  writeFileSync(file,Buffer.concat([bytes,Buffer.from('\n')]));
  const stale = run('--plan',planFile);
  assert.equal(stale.status,3);
  assert.equal(JSON.parse(stale.stderr).code,'source_read_plan_source_changed');
});

const bankSettings = {amountMode:'amount_direction',currency:'CNY',dateFormat:'YYYY-MM-DD',negativeAmount:'reject',
  directionLabels:{inflow:['收'],outflow:['付']}};
const materialScope = {enterpriseKey:'SYNTHETIC-SCOPE',accountSetId:'BOOK',period:'2026-Q1',currency:'CNY',unit:'yuan'};
function materialResult(source, plan, mapping) {
  const type = 'bank_'+source.extension.slice(1);
  const settings = {format:'bank-'+source.extension.slice(1)+'-v1',ownerEnterpriseKey:materialScope.enterpriseKey,bankAccountId:'BANK-A',
    ...bankSettings,...mapping,...(plan && {readPlan:{...plan,kind:'bank-material'}})};
  return preflightMaterials({scope:materialScope,sources:[{sourceId:'B',kind:type,scope:materialScope,text:sourceText(type,source.bytes),
    fileSha256:source.sha256,mapping:settings}]});
}

test('已定位余额逐笔验证陌生发生额，正倒序均拒绝仅在无期初佐证的端点不同的两列',async () => {
  const header = ['日期','收支方向','甲列','乙列','余额','佣金'];
  const positions = {date:1,direction:2,amount:3,balance:5};
  const named = {date:'日期',direction:'收支方向',amount:'甲列',balance:'余额'};
  const body = [['2026-01-03','收','21.34','0.29','121.34','21.34'],
    ['2026-01-04','付','16.80','0.17','104.54','16.80'],['2026-01-05','收','2.75','0.12','107.29','2.75']];
  for (const reverse of [false,true]) for (const ambiguity of [false,true]) {
    const data = body.map((r,i) => [r[0],r[1],r[2],ambiguity && i>0 ? r[2] : r[3],r[4],r[5]]);
    if (reverse) data.reverse();
    const source = asSource(Buffer.from([header,...data].map(r=>r.join(',')).join('\r\n')),'.csv');
    for (const [at,expected] of [[3,!ambiguity],[4,false],[6,false]]) {
      const plan = sourcePlan(source,1,{columns:{...positions,amount:at}});
      const mapping = {...bankSettings,columns:{...named,amount:header[at-1]}};
      const extract = options => extractBankStatement(source,{period,...options});
      if (expected) {
        assert.doesNotThrow(() => verifyMappedBankCsv(source.bytes.toString('utf8'),mapping));
        assert.equal((await inspectBankSource(source,{readPlan:plan})).planValidated,true);
        assert.equal((await extract({readPlan:plan})).statement.locations.length,3);
        assert.equal((await extract({mapping})).statement.locations.length,3);
      } else {
        assert.throws(() => verifyMappedBankCsv(source.bytes.toString('utf8'),mapping),/source_read_plan_field_(?:conflict|unproved)/);
        await assert.rejects(inspectBankSource(source,{readPlan:plan}),/source_read_plan_field_(?:conflict|unproved)/);
        await assert.rejects(extract({mapping}),/source_read_plan_field_(?:conflict|unproved)/);
      }
      for (const receipt of [materialResult(source,plan), materialResult(source,null,mapping)]) {
        assert.equal(receipt.ok,expected,JSON.stringify(receipt.errors));
        assert.equal(receipt.records.length,expected ? 3 : 0);
      }
    }
  }
  const single = asSource(Buffer.from('日期,方向,甲栏\n2026-01-03,收,8.13'),'.csv');
  const plan = sourcePlan(single,1,{columns:{date:1,direction:2,amount:3}});
  await assert.rejects(extractBankStatement(single,{period,readPlan:plan}),{code:'source_read_plan_field_unproved'});
  assert.equal(materialResult(single,plan).ok,false);
});

test('离线与结单按合并范围核清本方币种和余额，封面及打印附注对所选交易页生效',async () => {
  const headings = ['日期','收支方向','币种','余额','金额','币种','余额'];
  const columns = {date:1,direction:2,amount:5,currency:6,balance:7};
  const named = {date:'日期',direction:'收支方向',amount:'金额',currency:'币种',balance:'余额'};
  for (const variant of ['空号','对手号','封面本方号码','封面单位','封面打印币种']) {
    const book = new ExcelJS.Workbook(), cover = book.addWorksheet('封面'), tab = book.addWorksheet('明细');
    cover.getCell('A1').value='本方账号';
    if (variant==='对手号') {cover.getCell('A3').value='对方账号';cover.getCell('B3').value=other;}
    if (variant==='封面本方号码') cover.getCell('B1').value=other;
    if (variant==='封面单位') {cover.getCell('A4').value='单位';cover.getCell('A5').value='万元';}
    if (variant==='封面打印币种') cover.headerFooter.oddFooter='&C本方结算币种：美元';
    tab.mergeCells('C2:D2'); tab.mergeCells('F2:G2');
    tab.getCell('C2').value='对手方信息';tab.getCell('F2').value='本方信息';
    tab.getRow(3).values=headings;
    tab.getRow(4).values=['2026-01-03','收','USD','1571.55','21.34','CNY','121.34'];
    tab.getRow(5).values=['2026-01-04','付','HKD','1184.18','16.80','CNY','104.54'];
    const source=asSource(Buffer.from(await book.xlsx.writeBuffer()),'.xlsx');
    const plan=sourcePlan(source,3,{table:2,columns});
    const view=await extractBankStatement(source,{period,readPlan:plan});
    const valid=['空号','对手号'].includes(variant);
    if (valid) {
      assert.deepEqual(view.errors,[]);
      assert.equal(view.statement.accountNumbers,undefined);
      assert.match(view.csvText,/121\.34/);
    }
    if (variant==='封面本方号码') assert.deepEqual(view.statement.accountNumbers.map(a=>a.digest),[statementAccountDigest(other)]);
    if (variant.includes('单位') || variant.includes('打印')) assert.ok(view.errors.some(e=>e.code==='statement_currency_or_unit_unsupported'));
    for (const receipt of [materialResult(source,plan),materialResult(source,null,{sheet:tab.name,headerRow:3,columns:named})]) {
      assert.equal(receipt.ok,valid,JSON.stringify(receipt.errors));
      assert.deepEqual(receipt.records.map(r=>r.data.balance),valid ? ['121.34','104.54'] : []);
      if (valid) assert.equal(receipt.records[0].location.fields.balance.cell,'G4');
    }
    const wrong={...plan,columns:{...columns,currency:3,balance:4}};
    await assert.rejects(inspectBankSource(source,{readPlan:wrong}),/source_read_plan_(?:header_ambiguous|field_conflict)/);
    assert.deepEqual(materialResult(source,wrong).records,[]);
  }
});

test('旧 CSV 的未映射本方号码及计量栏同样取逐笔原值，留空与对手声明分别处理',() => {
  const mapping={...bankSettings,columns:{date:'日期',amount:'金额',direction:'方向'}};
  const csv=(first,second,unit)=>'日期,金额,方向,本方账号,金额单位,对方账号,手续费币种\n'+
    ['2026-01-03','21.34','收',first,'元',other,'USD'].join(',')+'\n'+
    ['2026-01-04','16.80','付',second,unit,other,'JPY'].join(',');
  assert.deepEqual(verifyMappedBankCsv(csv('','',''),mapping),[]);
  assert.deepEqual(verifyMappedBankCsv(csv(own,other,'元'),mapping).map(entry=>entry.digest),
    [statementAccountDigest(own),statementAccountDigest(other)]);
  assert.throws(()=>verifyMappedBankCsv(csv(own,own,'万元'),mapping),{code:'statement_currency_or_unit_unsupported'});
  assert.throws(()=>verifyMappedBankCsv(csv(own,'****0438','元'),mapping),{code:'statement_bank_account_unverified'});
});
