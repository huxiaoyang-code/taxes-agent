import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { extractBankStatement, inspectBankSource } from '../server/bank-statement-source.mjs';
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
