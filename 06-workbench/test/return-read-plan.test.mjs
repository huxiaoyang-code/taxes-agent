import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {reviewDeliveryVat} from '../server/delivery-vat-review.mjs';
import {inspectReturnSource,readReturnOriginal,returnValues} from '../server/return-read-plan.mjs';
import {name,period,paper,vatLedger,items,formWithPreparer,preparerFormColumns} from './helpers/return-read-fixture.mjs';
import {noteUnitCases,rowUnitCases,mergedUnitCases,renderReturnPdf} from './helpers/return-unit-ownership-fixture.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const taxpayerId='SYNTHETICVAT9001', expectedValues={24:'2000',25:'-100',26:'0',27:'2000',32:'-100'};
const csvCols={period:1,item:2,generalYtd:3,refundCurrent:4,taxpayerName:5,generalCurrent:6,line:7,refundYtd:8,taxpayerId:9};
const csvHeader='归属月份,申报项目说明,一般项目本年累计,即征即退项目本月数（元）,填报单位,一般项目当月申报数（元）,申报序号,即征即退项目本年累计,纳税人识别号';
const sourceRows=items.map(([number,item,amount],i)=>[period,item,170+i,0,name,amount,number,80+i,taxpayerId].join(','));
const csvBody=['"LOCAL_ONLY_RETURN_HEADING\n合成来源说明"','',csvHeader,...sourceRows].join('\n');
function original(body,extension='.csv') {
  const bytes=Buffer.from(body);
  return {name:'甲/原始附件'+extension,extension,bytes,sha256:digest(bytes)};
}
function planFor(source,columns=csvCols,headerRow=4) {
  return {kind:'vat',sourceSha256:digest(source.bytes),table:1,headerRow,columns};
}
function withPlan(source,plan) {
  const bytes=Buffer.from(JSON.stringify(plan));
  return [source,{name:source.name+'.read-plan.json',bytes,sha256:digest(bytes)}];
}
function review(sources,files=[{name:'税费底稿.csv',bytes:Buffer.from(paper)}],ledger=vatLedger,enterpriseName=name) {
  return reviewDeliveryVat({period,enterpriseName,taxpayerId,vatLedger:ledger,sources,files});
}
const codes=result=>result.issues.map(i=>i.code);

test('CSV 计划按原物理行与重排列重读，布局回执保留字段类型与位置',()=>{
  const source=original(csvBody), plan=planFor(source);
  const layout=inspectReturnSource(source,{offset:1,limit:1});
  assert.deepEqual([layout.rows[0].row,layout.nextOffset,layout.totalRows,layout.sourceSha256],[4,2,7,digest(source.bytes)]);
  assert.equal(layout.rows[0].cells.find(c=>c.column===6).type,'generalCurrent');
  const result=inspectReturnSource(source,{readPlan:plan});
  assert.equal(result.planValidated,true);
  const listed=JSON.stringify(result);
  for (const privateValue of [name,taxpayerId,'LOCAL_ONLY_RETURN_HEADING','归属月份','应纳税额合计',period]) assert(!listed.includes(privateValue));
  const rows=readReturnOriginal(source,{readPlan:plan});
  assert.deepEqual(returnValues(rows),{values:expectedValues,findings:[]});
  assert.deepEqual([rows[1].generalCurrent,rows[1].generalYtd,rows[1].refundCurrent,rows[1].refundYtd],['-1','171','0','81']);
  assert.deepEqual(rows[1].location,{row:6,column:6});
  assert.equal(review([source]).coverage.originals,0);
  assert.deepEqual(review(withPlan(source,plan)),{issues:[],coverage:{originals:1,originalLines:5,workpapers:1,ledgerRows:4}});
  assert.equal(review([],withPlan(source,plan)).coverage.originals,0);
});

function vatCli(t) {
  const dir=mkdtempSync(join(tmpdir(),'synthetic-vat-reader-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const entry=fileURLToPath(new URL('../server/source-read.mjs',import.meta.url)), db=join(dir,'unused.sqlite');
  return {db,read(bytes,plan,extension='.csv') {
    const sourcePath=join(dir,'合成税表'+extension), planPath=sourcePath+'.read-plan.json';
    writeFileSync(sourcePath,bytes);
    const args=[entry,'--kind','vat','--source',sourcePath,'--limit','2'];
    if (plan!==undefined) {
      writeFileSync(planPath,JSON.stringify(plan));
      args.push('--plan',planPath);
    }
    return spawnSync(process.execPath,args,{
      env:{...process.env,FINANCE_SOURCE_ROOT:dir,FINANCE_DATABASE_PATH:db},encoding:'utf8',windowsHide:true});
  }};
}

test('本机 CLI 对原件位置计划给出验证回执，文件变更后给出稳定错误码',t=>{
  const cli=vatCli(t),source=original(csvBody),plan=planFor(source);
  const ok=cli.read(source.bytes,plan);
  assert.equal(ok.status,0,ok.stderr);
  const view=JSON.parse(ok.stdout);
  assert.deepEqual([view.planValidated,view.sourceSha256,view.rows.length],[true,digest(source.bytes),2]);
  for (const privateValue of [name,taxpayerId,'LOCAL_ONLY_RETURN_HEADING','归属月份']) assert(!ok.stdout.includes(privateValue));
  const stale=cli.read(csvBody+'\n',plan);
  assert.equal(stale.status,3);
  assert.equal(JSON.parse(stale.stderr).code,'source_read_plan_source_changed');
  assert(!existsSync(cli.db));
});

const unitColumns={line:1,item:2,taxpayerName:3,generalCurrent:4,generalYtd:5,refundCurrent:6,refundYtd:7,period:8,taxpayerId:9};
const unitHeader='栏次,项目,纳税人名称,一般项目本月数,一般项目本年累计,即征即退项目本月数,即征即退项目本年累计,税款所属期,纳税人识别号';
const printedAmounts=['18.64','4.37','0','7.20','15.81'];
const yuanLedger={currentMinor:'1864',openingMinor:'437',paidMinor:'720',closingMinor:'1581'};
const wanLedger={currentMinor:'18640000',openingMinor:'4370000',paidMinor:'7200000',closingMinor:'15810000'};

function unitForm({header=unitHeader,amounts=printedAmounts,ytd='103.82',refundCurrent='0',refundYtd='81',rowUnit,currency,notes=[]}={}) {
  const rows=items.map(([line,item],i)=>{
    const cells=[line,item,name,amounts[i],ytd,refundCurrent,refundYtd,period,taxpayerId];
    if (rowUnit!==undefined) cells.push(Array.isArray(rowUnit)?rowUnit[i]:rowUnit);
    if (currency!==undefined) cells.push(currency);
    return cells.join(',');
  });
  const headings=[header];
  if (rowUnit!==undefined) headings.push('金额计量单位');
  if (currency!==undefined) headings.push('币种');
  return original([headings.join(','),...rows,...notes].join('\n'));
}
function unitPosition(row,column,appliesTo,area='body') {
  return {table:1,area,row,column,appliesTo};
}
function unitPlan(source,...positions) {
  return {...planFor(source,unitColumns,1),moneyUnits:positions};
}
// 底稿把四个栏次各自与账簿对平。只有重开原表取数才能辨别两本账哪本正确。
function reconcileLedger(sources,ledger,enterpriseName=name) {
  const rows=[['本期应纳',24,'currentMinor'],['期初未缴',25,'openingMinor'],['本期已缴',27,'paidMinor'],['期末未缴',32,'closingMinor']];
  const workpaper=[paper.split('\n')[0],...rows.map(([label,line,key])=>{
    const amount=(Number(ledger[key])/100).toFixed(2);
    return ['增值税',label,line,amount,label,amount].join(',');
  })].join('\n');
  return review(sources,[{name:'合成账税核对.csv',bytes:Buffer.from(workpaper)}],ledger,enterpriseName);
}

const missingUnit='vat_form_amount_unit_missing';
function missingAt(result,column,row) {
  const position=(row===undefined?'':'第'+row+'行')+'第'+column+'列';
  assert(result.issues.some(i=>i.code===missingUnit && i.location.includes(position)),JSON.stringify(result));
}

test('无单位的旧表可预览；旧列计划、人民币币种、累计列的元和填列精度都不能证明一般本月的单位',t=>{
  const cli=vatCli(t);
  const old=original(csvBody.replaceAll('（元）',''));
  const preview=cli.read(old.bytes);
  assert.equal(preview.status,0,preview.stderr);
  const layout=JSON.parse(preview.stdout);
  assert.equal(layout.sourceSha256,old.sha256);
  assert.equal(layout.planValidated,undefined);
  assert(layout.rows.find(r=>r.row===4).cells.some(c=>c.column===6 && c.type==='generalCurrent'));
  const rejected=cli.read(old.bytes,planFor(old));
  assert.equal(rejected.status,3);
  assert.equal(JSON.parse(rejected.stderr).code,missingUnit);
  missingAt(review(withPlan(old,planFor(old))),6);
  for (const source of [unitForm(),unitForm({currency:'人民币'}),unitForm({currency:'人民币元'}),
    unitForm({header:unitHeader.replace('一般项目本年累计','一般项目本年累计（元）'),currency:'CNY'}),
    unitForm({header:unitHeader.replace('一般项目本月数','一般项目本月数（列至角分）'),currency:'人民币'})]) {
    const oldPlan=planFor(source,unitColumns,1);
    for (const bundle of [[source],withPlan(source,oldPlan)]) {
      const checked=reconcileLedger(bundle,yuanLedger);
      missingAt(checked,4);
      assert.equal(checked.coverage.ledgerRows,0);
    }
    assert.throws(()=>inspectReturnSource(source,{readPlan:oldPlan}),{code:missingUnit});
  }
  assert(!existsSync(cli.db));
});

test('填表人后的 B7 留白，C7 独立约束 D 列，E1 的元只属于即征即退；补证后保留万元差额',t=>{
  const cli=vatCli(t),general=unitPosition(7,3,'generalCurrent'),refund=unitPosition(1,5,'refundCurrent');
  for (const unit of ['万元','元']) {
    const source=original(formWithPreparer({unit,amounts:printedAmounts}));
    const base=planFor(source,preparerFormColumns,1);
    const incomplete={...base,moneyUnits:[refund]};
    const rejected=cli.read(source.bytes,incomplete);
    assert.equal(rejected.status,3);
    const error=JSON.parse(rejected.stderr);
    assert.equal(error.code,missingUnit);
    assert.equal(error.location.column,4);
    assert(Number.isSafeInteger(error.location.row));
    assert.match(error.hint,/单位/);
    for (const local of [name,printedAmounts[0],'填表人']) assert(!rejected.stderr.includes(local));
    const checked=reconcileLedger(withPlan(source,incomplete),yuanLedger);
    missingAt(checked,4);
    assert.equal(checked.coverage.ledgerRows,0);

    const covered={...base,moneyUnits:[general,refund]};
    const accepted=cli.read(source.bytes,covered);
    assert.equal(accepted.status,0,accepted.stderr);
    assert.equal(JSON.parse(accepted.stdout).planValidated,true);
    const full=reconcileLedger(withPlan(source,covered),yuanLedger);
    if (unit==='万元') {
      const partiallyCovered={...base,moneyUnits:[general]};
      const partial=reconcileLedger(withPlan(source,partiallyCovered),yuanLedger);
      missingAt(partial,5);
      assert.throws(()=>inspectReturnSource(source,{readPlan:partiallyCovered}),{code:missingUnit});
      for (const result of [partial,full]) {
        const gap=result.issues.find(i=>i.code==='vat_ledger_reconciliation' && i.location==='本期应纳 / 第24栏');
        assert.deepEqual([gap?.actual,gap?.expected,gap?.differenceMinor],['1864','18640000','-18638136']);
      }
      assert(!codes(full).includes(missingUnit));
      for (const legacy of [[source],withPlan(source,base)]) {
        assert(codes(reconcileLedger(legacy,yuanLedger)).includes('vat_form_amount_scope_unverified'));
      }
    } else {
      assert.deepEqual(full,{issues:[],coverage:{originals:1,originalLines:5,workpapers:1,ledgerRows:4}});
      for (const legacy of [[source],withPlan(source,base)]) assert.deepEqual(reconcileLedger(legacy,yuanLedger).issues,[]);
    }
    const misapplied={...base,moneyUnits:[{...general,appliesTo:'table'},refund]};
    assert.throws(()=>inspectReturnSource(source,{readPlan:misapplied}),{code:'vat_form_amount_scope_unverified'});
  }
});

test('同样印着元，备注可以约束本表，受托方和历史所属期的声明各归原主语',()=>{
  const source=unitForm({notes:['备注,金额单位：元']});
  const plan=unitPlan(source,unitPosition(7,2,'table'));
  assert.deepEqual(reconcileLedger(withPlan(source,plan),yuanLedger).issues,[]);
  for (const [note,column] of [
    ['上期说明,金额单位：元',2],
    ['上期所属期,2026-08,金额单位：元',3],
    ['受托机构名称：合成代办；金额单位：元',1],
  ]) {
    const other=unitForm({notes:[note]}), mapping=unitPlan(other,unitPosition(7,column,'table'));
    assert.throws(()=>inspectReturnSource(other,{readPlan:mapping}),{code:'vat_form_amount_scope_unverified'});
    assert(codes(reconcileLedger(withPlan(other,mapping),yuanLedger)).includes('vat_form_amount_scope_unverified'));
  }
});

const ownershipForm={enterprise:'合成青禾器材有限公司',month:period,taxpayerId,amounts:['18.64','4.37','0.00','7.20','15.81']};
function verifyUnitSources(t,samples) {
  const cli=vatCli(t);
  for (const sample of samples) {
    const source=original(sample.bytes,sample.extension);
    const plan={...planFor(source,sample.columns,sample.headerRow),moneyUnits:sample.moneyUnits};
    const check=cli.read(source.bytes,plan,sample.extension);
    const result=reconcileLedger(withPlan(source,plan),yuanLedger,ownershipForm.enterprise);
    if (sample.issue) {
      assert.equal(check.status,3,sample.label+' '+check.stdout);
      const error=JSON.parse(check.stderr);
      assert.equal(error.code,sample.issue,sample.label+' '+check.stderr);
      assert(error.location.row>0 && error.location.column>0,sample.label);
      if (sample.extension==='.pdf') assert.equal(error.location.page,1,sample.label);
      const position='第'+error.location.row+'行第'+error.location.column+'列';
      assert(result.issues.some(i=>i.code===sample.issue && i.location.includes(position)),sample.label+' '+JSON.stringify(result));
    } else {
      assert.equal(check.status,0,sample.label+' '+check.stderr);
      const receipt=JSON.parse(check.stdout);
      assert.deepEqual([receipt.planValidated,receipt.sourceSha256],[true,source.sha256],sample.label);
      const amounts=returnValues(readReturnOriginal(source,{readPlan:plan}));
      assert.deepEqual(amounts,{values:{24:'1864',25:'437',26:'0',27:'720',32:'1581'},findings:[]},sample.label);
      assert.deepEqual(result,{issues:[],coverage:{originals:1,originalLines:5,workpapers:1,ledgerRows:4}},sample.label);
    }
  }
  assert(!existsSync(cli.db));
}

test('中性标题旁的本表声明独立取证，移动位置后仍与外方和上期的声明区分',t=>{
  const samples=noteUnitCases(ownershipForm);
  assert.equal(digest(samples[0].bytes),'d751d53e8ade77ac399edaa5c8105d3bc6283131ae155803f4ebcb7b554a2bc8');
  verifyUnitSources(t,samples);
});

test('两列逐笔计量按金额栏和物理行核实，冲突不受引用次序、漏引或表头影响',t=>{
  verifyUnitSources(t,rowUnitCases(ownershipForm));
});

test('空白即退本月无需折算，印有零的即退本月仍要独立证明其单位',()=>{
  const header=unitHeader.replace('一般项目本月数','一般项目本月数（元）');
  const current=unitPosition(1,4,'generalCurrent');
  for (const refundCurrent of ['','—','0.00','1.00']) {
    const source=unitForm({header,refundCurrent}), plan=unitPlan(source,current);
    const result=reconcileLedger(withPlan(source,plan),yuanLedger);
    if (refundCurrent==='' || refundCurrent==='—') {
      assert.equal(inspectReturnSource(source,{readPlan:plan}).planValidated,true);
      assert.deepEqual(result.issues,[]);
    } else {
      assert.throws(()=>inspectReturnSource(source,{readPlan:plan}),{code:missingUnit});
      missingAt(result,6);
    }
  }
});

test('逐行单位按实际坐标覆盖，缺证的零值与币种不能兜底，其他已证行的账差仍须披露',t=>{
  const all=unitForm({rowUnit:'元',currency:'人民币'}),oldPlan=planFor(all,unitColumns,1);
  for (const bundle of [[all],withPlan(all,oldPlan),withPlan(all,unitPlan(all))]) {
    assert.deepEqual(reconcileLedger(bundle,yuanLedger).issues,[]);
  }
  const cli=vatCli(t), positions=items.map((_,i)=>unitPosition(i+2,10,'table'));
  for (const [unit,ledger] of [['元',yuanLedger],['万元',wanLedger]]) {
    const source=unitForm({rowUnit:unit,currency:'人民币'});
    const plan=unitPlan(source,...positions);
    const accepted=cli.read(source.bytes,plan);
    assert.equal(accepted.status,0,accepted.stderr);
    assert.equal(JSON.parse(accepted.stdout).planValidated,true);
    assert.deepEqual(reconcileLedger(withPlan(source,plan),ledger).issues,[]);
    const four=unitPlan(source,...positions.slice(0,-1));
    const partial=reconcileLedger(withPlan(source,four),ledger);
    missingAt(partial,4,6);
    missingAt(partial,6,6);
    assert.equal(partial.coverage.ledgerRows,3);
    assert.throws(()=>inspectReturnSource(source,{readPlan:four}),err=>err.code===missingUnit && err.location?.row===6);
  }
  for (const [label,missingColumn,ledgerRows] of [['一般项目本月数',6,4],['即征即退项目本月数',4,0]]) {
    const scoped=original(all.bytes.toString('utf8').replace('金额计量单位',label+'金额计量单位'));
    const result=reconcileLedger(withPlan(scoped,planFor(scoped,unitColumns,1)),yuanLedger);
    missingAt(result,missingColumn);
    assert.equal(result.coverage.ledgerRows,ledgerRows);
  }
  const rowUnit=['元','元','','元','元'];
  const partial=unitForm({rowUnit,currency:'人民币',amounts:['19.64',...printedAmounts.slice(1)]});
  const plan=planFor(partial,unitColumns,1);
  for (const bundle of [[partial],withPlan(partial,plan)]) {
    const result=reconcileLedger(bundle,yuanLedger);
    missingAt(result,4,4);
    missingAt(result,6,4);
    const gap=result.issues.find(i=>i.code==='vat_ledger_reconciliation' && i.location==='本期应纳 / 第24栏');
    assert.deepEqual([gap?.actual,gap?.expected,gap?.differenceMinor],['1864','1964','-100']);
  }
  assert.throws(()=>inspectReturnSource(partial,{readPlan:plan}),err=>err.code===missingUnit && err.location?.column===4 && err.location.row===4);
  const supplemented=unitForm({rowUnit,currency:'人民币',notes:['本表金额单位：元']});
  const footer=unitPosition(7,1,'table');
  assert.deepEqual(reconcileLedger(withPlan(supplemented,unitPlan(supplemented,footer)),yuanLedger).issues,[]);
  const contradiction=unitForm({rowUnit:'万元',notes:['本表金额单位：元']});
  for (const positionsToCheck of [[footer],[...positions,footer]]) {
    assert.throws(()=>inspectReturnSource(contradiction,{readPlan:unitPlan(contradiction,...positionsToCheck)}),{code:'vat_form_amount_scope_unverified'});
  }
  const mixedRows=unitForm({rowUnit:['元','万元','元','元','元']});
  assert.throws(()=>inspectReturnSource(mixedRows,{readPlan:unitPlan(mixedRows,...positions)}),{code:'vat_form_amount_scope_unverified'});
});

test('A7 备注的万元约束全表，18.64 万元与 186,400 元核平，原数照录到账保留四项差额',t=>{
  const source=unitForm({notes:['备注：本表金额均以万元列示']});
  const plan=unitPlan(source,unitPosition(7,1,'table')),bundle=withPlan(source,plan);
  const cli=vatCli(t).read(source.bytes,plan);
  assert.equal(cli.status,0,cli.stderr);
  assert.equal(JSON.parse(cli.stdout).planValidated,true);
  const result=returnValues(readReturnOriginal(source,{readPlan:plan}));
  assert.deepEqual(result,{values:{24:'18640000',25:'4370000',26:'0',27:'7200000',32:'15810000'},findings:[]});

  const wrong=reconcileLedger(bundle,yuanLedger);
  assert.deepEqual(wrong.issues.filter(i=>i.code==='vat_ledger_reconciliation').map(i=>[i.location,i.actual,i.expected,i.differenceMinor]),[
    ['本期应纳 / 第24栏','1864','18640000','-18638136'],['期初未缴 / 第25栏','437','4370000','-4369563'],
    ['本期已缴 / 第27栏','720','7200000','-7199280'],['期末未缴 / 第32栏','1581','15810000','-15808419']]);
  assert.equal(wrong.issues.find(i=>i.code==='vat_workpaper_value_mismatch').expected,'原表 186400.00 元 / 账库 18.64 元');
  assert.deepEqual(reconcileLedger(bundle,wanLedger),{issues:[],coverage:{originals:1,originalLines:5,workpapers:1,ledgerRows:4}});
  for (const legacy of [[source],withPlan(source,planFor(source,unitColumns,1))]) {
    const receipt=reconcileLedger(legacy,yuanLedger);
    assert(codes(receipt).includes('vat_form_amount_scope_unverified'),JSON.stringify(receipt));
  }
  const reworded=unitForm({notes:['附注：上列数值的度量口径是万元']});
  assert.deepEqual(reconcileLedger(withPlan(reworded,unitPlan(reworded,unitPosition(7,1,'table'))),wanLedger).issues,[]);
  assert(codes(reconcileLedger([reworded],yuanLedger)).includes('vat_form_amount_scope_unverified'));
});

test('D1 元及列至角分允许按元核账，各金额栏单独标注的万元只适用于原列',t=>{
  const precisionHeader=unitHeader.replace('一般项目本月数','一般项目本月数（元，列至角分）');
  const source=unitForm({header:precisionHeader,rowUnit:'元（列至角分）'});
  const current=unitPosition(1,4,'generalCurrent'), plan=unitPlan(source,current);
  const cli=vatCli(t).read(source.bytes,plan);
  assert.equal(cli.status,0,cli.stderr);
  assert.equal(JSON.parse(cli.stdout).rows[0].cells.find(c=>c.column===4).type,'generalCurrent');
  for (const bundle of [[source],withPlan(source,planFor(source,unitColumns,1)),withPlan(source,plan)])
    assert.deepEqual(reconcileLedger(bundle,yuanLedger).issues,[]);

  const splitHeader=precisionHeader.replaceAll('本年累计','本年累计（万元）').replace('即征即退项目本月数','即征即退项目本月数（万元）');
  const split={header:splitHeader,ytd:'0.000001',refundCurrent:'0.000000',refundYtd:'0.000002'};
  const mixed=unitForm(split), ytd=unitPosition(1,5,'generalYtd');
  const refunds=[unitPosition(1,6,'refundCurrent'),unitPosition(1,7,'refundYtd')];
  assert.deepEqual(reconcileLedger(withPlan(mixed,unitPlan(mixed,current,ytd,...refunds)),yuanLedger).issues,[]);
  for (const appliesTo of ['table','generalCurrent']) {
    const widened=unitPlan(mixed,current,{...ytd,appliesTo},...refunds);
    assert.throws(()=>inspectReturnSource(mixed,{readPlan:widened}),{code:'vat_form_amount_scope_unverified'});
    assert(codes(reconcileLedger(withPlan(mixed,widened),yuanLedger)).includes('vat_form_amount_scope_unverified'));
  }
  for (const [value,code] of [['0.000001','vat_other_tax_scope_requires_review'],['0.0000001','vat_form_field_unverified']]) {
    const refund=unitForm({...split,refundCurrent:value}), readPlan=unitPlan(refund,current,ytd,...refunds);
    const issues=reconcileLedger(withPlan(refund,readPlan),yuanLedger).issues;
    const issue=issues.find(i=>i.code===code);
    assert.match(issue?.location ?? '',/24栏.*第2行第6列/,JSON.stringify({value,issues}));
    if (code==='vat_form_field_unverified') assert.throws(()=>inspectReturnSource(refund,{readPlan}),{code});
  }
});

test('引用金额、币种、精度和人为倍率均不能代替原件计量单位，漏掉相反声明也要拦截',()=>{
  const wan='备注：本表金额均以万元列示', footer=unitPosition(7,1,'table');
  const cases=[
    [unitForm({notes:[wan]}),unitPosition(2,4,'table')],
    [unitForm({notes:['币种：人民币']}),footer],
    [unitForm({notes:['填列精度：列至角分']}),footer],
    [unitForm({notes:[wan+'；本期不适用上述示例']}),footer],
    [unitForm({notes:[wan,'备注：本表金额均以人民币元列示']}),footer],
    [unitForm({notes:[wan,'币种：美元']}),footer],
  ];
  for (const [source,position] of cases) {
    const plan=unitPlan(source,position);
    assert.throws(()=>inspectReturnSource(source,{readPlan:plan}),{code:'vat_form_amount_scope_unverified'});
    assert(codes(reconcileLedger(withPlan(source,plan),yuanLedger)).includes('vat_form_amount_scope_unverified'));
  }
  const source=unitForm({notes:[wan]}), forged=unitPlan(source,{...footer,multiplier:1});
  assert.throws(()=>inspectReturnSource(source,{readPlan:forged}),{code:'source_read_plan_invalid'});
  assert(codes(reconcileLedger(withPlan(source,forged),yuanLedger)).includes('source_read_plan_invalid'));
});

test('万元的小数须先按原单位换算，正负一分可以核平，次分须退回',()=>{
  const note='备注：本表金额均以万元列示', unit=unitPosition(7,1,'table');
  const source=unitForm({notes:[note],amounts:['0.000001','-0.000001','0','0','0']});
  const plan=unitPlan(source,unit);
  assert.deepEqual(returnValues(readReturnOriginal(source,{readPlan:plan})),{values:{24:'1',25:'-1',26:'0',27:'0',32:'0'},findings:[]});
  const ledger={currentMinor:'1',openingMinor:'-1',paidMinor:'0',closingMinor:'0'};
  assert.deepEqual(reconcileLedger(withPlan(source,plan),ledger).issues,[]);
  const cents=unitForm({notes:['本表金额单位：分'],amounts:['1','-1','0','0','0'],ytd:'10382'});
  assert.deepEqual(reconcileLedger(withPlan(cents,unitPlan(cents,unit)),ledger).issues,[]);
  const fractional=unitForm({notes:[note],amounts:['0.0000001','-0.0000001','0','0','0']});
  const bad=unitPlan(fractional,unit);
  assert.throws(()=>inspectReturnSource(fractional,{readPlan:bad}),{code:'vat_form_field_unverified'});
  assert(codes(reconcileLedger(withPlan(fractional,bad),ledger)).includes('vat_form_field_unverified'));
});

test('读取计划不能改原值、跳过表块、遗漏已印栏或把累计及即征即退作为一般项目本月',()=>{
  const source=original(csvBody), base=planFor(source);
  const rejects=(plan,code)=>assert.throws(()=>inspectReturnSource(source,{readPlan:plan}),{code});
  rejects({...base,value:20},'source_read_plan_invalid');
  rejects({...base,headerRow:3},'source_read_plan_header_missing');
  rejects({...base,columns:{...csvCols,refundYtd:8,unused:8}},'source_read_plan_columns_invalid');
  rejects({...base,columns:{...csvCols,generalCurrent:3,generalYtd:6}},'source_read_plan_field_conflict');
  rejects({...base,columns:{...csvCols,generalCurrent:4,refundCurrent:6}},'source_read_plan_field_conflict');
  rejects({...base,columns:Object.fromEntries(Object.entries(csvCols).filter(([f])=>f!=='refundCurrent'))},'source_read_plan_field_conflict');
  const missing=original(csvBody.replace('一般项目当月申报数','申报金额'));
  assert.throws(()=>inspectReturnSource(missing,{readPlan:planFor(missing)}),{code:'vat_form_amount_scope_unverified'});
  const disguised=original(csvBody.replace('一般项目当月申报数','一般项目上月与本月差额'));
  assert.throws(()=>inspectReturnSource(disguised,{readPlan:planFor(disguised)}),{code:'source_read_plan_field_conflict'});
  for (const [body,code] of [[csvBody+'\n补充,"未闭合引号','source_read_plan_csv_invalid'],
    [csvBody.replace('填报单位','扣缴义务人名称'),'source_read_plan_field_conflict'],
    [csvBody.replace('归属月份','上期所属期'),'source_read_plan_field_conflict'],
    [csvBody.replace('"LOCAL_ONLY_RETURN_HEADING\n合成来源说明"','"纳税人名称：合成乙公司\n"'),'vat_form_scope_unverified'],
    [csvBody.replace('"LOCAL_ONLY_RETURN_HEADING\n合成来源说明"','"金额单位：万元\n"'),'vat_form_amount_scope_unverified']]) {
    const bad=original(body);
    assert.throws(()=>inspectReturnSource(bad,{readPlan:planFor(bad)}),{code});
    assert(codes(review(withPlan(bad,planFor(bad)))).includes(code));
  }
  const extra=original(csvBody.replace(csvHeader,csvHeader+',另一栏目').replace(name+',20,24,80,'+taxpayerId,name+',20,24,80,'+taxpayerId+',900'));
  assert(codes(review(withPlan(extra,planFor(extra)))).includes('vat_form_amount_scope_unverified'));
  for (const value of ['合成乙企业','2026-10']) {
    const ambiguous=original(csvBody.replace(csvHeader,csvHeader+',另一字段').replaceAll(taxpayerId,taxpayerId+','+value));
    assert.throws(()=>inspectReturnSource(ambiguous,{readPlan:planFor(ambiguous)}),{code:'source_read_plan_field_unproved'});
  }
  const doubled=original(csvBody+'\n'+csvHeader+'\n'+sourceRows.join('\n'));
  assert.throws(()=>inspectReturnSource(doubled,{readPlan:planFor(doubled,csvCols,10)}),{code:'source_read_plan_header_ambiguous'});
  for (const body of [csvBody.replace('\n'+sourceRows[1],''),csvBody+'\n'+sourceRows[0],csvBody.replace('应纳税额合计','期末未缴税额')]) {
    const bad=original(body);
    assert.throws(()=>inspectReturnSource(bad,{readPlan:planFor(bad)}),{code:'vat_form_field_unverified'});
    assert(codes(review(withPlan(bad,planFor(bad)))).includes('vat_form_field_unverified'));
  }
  const other=original(csvBody+'\n'+[period,'按适用税率销售额',870,0.05,name,143,1,140,taxpayerId].join(','));
  const issue=review(withPlan(other,planFor(other))).issues.find(i=>i.code==='vat_other_tax_scope_requires_review');
  assert.match(issue.location,/1栏.*第4列/);
});

test('逐份原件、计划及当前账套和所属期独立复核，两版原件冲突保留待核',()=>{
  const source=original(csvBody), base=planFor(source);
  const other=original(csvBody.replace(name+',20,24',name+',21,24').replace(name+',-1,32',name+',0,32'));
  other.name='乙/另一版本.csv';
  assert(codes(review([...withPlan(source,base),...withPlan(other,planFor(other))])).includes('vat_original_versions_conflict'));
  assert(codes(review(withPlan(other,base))).includes('source_read_plan_source_changed'));
  assert.throws(()=>inspectReturnSource({...other,sha256:base.sourceSha256},{readPlan:base}),{code:'source_read_plan_source_changed'});
  const [raw,sidecar]=withPlan(source,base);
  assert(codes(review([raw,{...sidecar,bytes:Buffer.from(JSON.stringify({...base,table:2}))}])).includes('source_read_plan_source_changed'));
  assert(codes(review([sidecar])).includes('vat_read_plan_original_missing'));
  const unrelated={name:'其他/交易流水.csv',bytes:Buffer.from('交易日期,交易金额\n2026-09-01,20')};
  assert.deepEqual(review([raw,sidecar,unrelated,{name:unrelated.name+'.read-plan.json',bytes:Buffer.from('{')}]).issues,[]);
  for (const [body,code] of [[csvBody.replaceAll(period,'2025-06'),'vat_form_period_mismatch'],
    [csvBody.replaceAll(name,'合成乙企业'),'vat_form_scope_unverified'],[csvBody.replaceAll(taxpayerId,'OTHERID'),'vat_form_scope_unverified']]) {
    const bad=original(body);
    bad.name='乙/另一版本.csv';
    assert(codes(review([...withPlan(source,base),...withPlan(bad,planFor(bad))])).includes(code));
  }
});

const pdfColumns={item:1,line:3,refundCurrent:4,refundYtd:5,generalYtd:6,generalCurrent:7};
const pdfRows=items.map(([line,item,amount],i)=>['税款',item,line,'0',String(80+i),String(170+i),amount]);
function pdfSource(pages) {
  return original(renderReturnPdf(pages),'.pdf');
}

test('两个实际纵向合并单位格只有一行相交时仍须一致，结束后一行独立取数',t=>{
  verifyUnitSources(t,mergedUnitCases(ownershipForm));
});

test('PDF 按原页实际合并范围继承单位，纵向合并结束后的空格及另一个列组均须独立有据',()=>{
  const page={name,id:taxpayerId,rows:pdfRows};
  const unmarked=pdfSource([page]), old=planFor(unmarked,pdfColumns,2);
  assert.equal(inspectReturnSource(unmarked).sourceSha256,unmarked.sha256);
  assert.throws(()=>inspectReturnSource(unmarked,{readPlan:old}),{code:missingUnit});
  for (const bundle of [[unmarked],withPlan(unmarked,old)]) missingAt(review(bundle),7);

  const grouped=pdfSource([{...page,generalGroup:'一般项目（元）',refundGroup:'即征即退项目（元）'}]);
  const refund=unitPosition(1,4,'refundCurrent');
  const both={...planFor(grouped,pdfColumns,2),moneyUnits:[unitPosition(1,6,'generalCurrent'),refund]};
  assert.deepEqual(review(withPlan(grouped,both)).issues,[]);
  const one={...both,moneyUnits:[refund]};
  missingAt(review(withPlan(grouped,one)),7);

  const rowUnits=['元','','','',''];
  const covered=pdfSource([{...page,rowUnits,unitSpan:[3,7]}]);
  const base=planFor(covered,pdfColumns,2),anchor=unitPosition(3,8,'table');
  for (const plan of [base,{...base,moneyUnits:[anchor]}]) assert.deepEqual(review(withPlan(covered,plan)).issues,[]);
  const blankInside={...base,moneyUnits:[unitPosition(4,8,'table')]};
  assert.throws(()=>inspectReturnSource(covered,{readPlan:blankInside}),{code:'vat_form_amount_scope_unverified'});
  const cut=pdfSource([{...page,rowUnits,unitSpan:[3,6]}]);
  const cutBase=planFor(cut,pdfColumns,2);
  for (const plan of [cutBase,{...cutBase,moneyUnits:[anchor]}]) {
    const missing=review(withPlan(cut,plan));
    missingAt(missing,7,7);
    missingAt(missing,4,7);
    assert(missing.issues.filter(i=>i.code===missingUnit).every(i=>i.location.includes('第1页')));
  }
});

test('文本 PDF 在同一原表的合并项目、两级表头和原页坐标重新取数',()=>{
  const page={name,id:taxpayerId,rows:pdfRows,margin:[[25,40,0,'本表金额单位：元']]};
  const source=pdfSource([page]);
  const columns=pdfColumns;
  const plan=planFor(source,columns,2);
  const structure=inspectReturnSource(source,{readPlan:plan});
  assert.equal(structure.planValidated,true);
  assert.deepEqual(structure.rows[0].cells.map(({column,type,throughColumn})=>[column,type,throughColumn]),
    [[1,'item',2],[3,'line',undefined],[4,'refundGroup',5],[6,'generalGroup',7]]);
  assert.deepEqual([structure.rows[1].page,structure.rows[1].row,structure.rows[1].unit],[1,2,'pt']);
  assert.equal(structure.rows[1].bbox.length,4);
  const rows=readReturnOriginal(source,{readPlan:plan});
  assert.deepEqual(returnValues(rows),{values:expectedValues,findings:[]});
  assert.deepEqual([rows[4].location.page,rows[4].location.row,rows[4].location.column,rows[4].generalYtd,rows[4].refundYtd],[1,7,7,'174','84']);
  assert.deepEqual(review([source]).issues,[]);
  assert.deepEqual(review(withPlan(source,plan)).issues,[]);
  assert.throws(()=>inspectReturnSource(source,{readPlan:{...plan,columns:{...columns,generalCurrent:6,generalYtd:7}}}),{code:'source_read_plan_field_conflict'});
  const variation=pdfSource([{...page,itemHeader:'申报事项说明',lineHeader:'原表序号'}]);
  assert.equal(review([variation]).coverage.originals,0);
  assert.deepEqual(review(withPlan(variation,planFor(variation,columns,2))).issues,[]);
  const otherOwner=pdfSource([{...page,nameContinuation:'合成子单位'}]);
  const otherIssues=codes(review(withPlan(otherOwner,planFor(otherOwner,columns,2))));
  assert(otherIssues.includes('vat_form_scope_unverified'));
  const mixed=pdfSource([page,{...page,name:'合成其他企业'}]);
  assert.throws(()=>inspectReturnSource(mixed,{readPlan:planFor(mixed,columns,2)}),{code:'source_read_plan_header_ambiguous'});
});

test('逐行单位、表尾金额声明和金额字面值均从同一份原表核实',()=>{
  const columns={line:1,generalYtd:2,item:3,taxpayerName:4,generalCurrent:5,period:6};
  const header='栏次,一般项目本年累计,项目,纳税人名称,一般项目本月数,税款所属期,金额计量单位';
  const body=[header,...items.map(([line,item,amount])=>[line,140,item,name,amount,period,'元'].join(','))].join('\n');
  function evaluate(raw,code) {
    const source=original(raw), plan=planFor(source,columns,1);
    if (code) assert.throws(()=>inspectReturnSource(source,{readPlan:plan}),{code});
    else assert.equal(inspectReturnSource(source,{readPlan:plan}).planValidated,true);
    for (const bundle of [[source],withPlan(source,plan)]) {
      const result=review(bundle);
      if (code) assert(codes(result).includes(code),JSON.stringify(result));
      else assert.deepEqual(result.issues,[]);
    }
  }
  evaluate(body);
  evaluate(body+'\n金额单位：人民币元（列至角分）');
  for (const unit of ['万元','分','USD']) evaluate(body.replace(',元\n',','+unit+'\n'),'vat_form_amount_scope_unverified');
  evaluate(body.replace(',元\n',',\n'),'vat_form_amount_unit_missing');
  for (const headerName of ['金额单位（请填写）','附加栏']) {
    evaluate(body.replace('金额计量单位',headerName).replace(',元\n',',万元\n'),'vat_form_amount_scope_unverified');
  }
  evaluate(body+'\n金额单位：万元','vat_form_amount_scope_unverified');
  evaluate(body.replace(name+',20,',name+',20万元,'),'vat_form_amount_scope_unverified');
  evaluate(body.replace('应纳税额合计','上期应纳税额合计'),'vat_form_field_unverified');
  evaluate(body.replace('期末未缴税额','期末未缴税额调整差额'),'vat_form_field_unverified');
});

test('受托方和办理月可与纳税人及税款所属期并列，位置计划不能覆盖原件角色',()=>{
  const roles='受托申报机构名称,申报月份,栏次,表内项目,一般项目本月数（元）';
  const header='纳税人名称（公章）：'+name+'\n税款所属时间：自2026年9月1日至2026年9月30日';
  const body=[header,roles,...items.map(([line,item,amount])=>['合成代理机构','2026-10',line,item,amount].join(','))].join('\n');
  const columns={line:3,item:4,generalCurrent:5};
  const source=original(body), plan=planFor(source,columns,3);
  assert.deepEqual(review([source]).issues,[]);
  assert.deepEqual(review(withPlan(source,plan)).issues,[]);
  for (const extra of [{period:2},{taxpayerName:1}]) {
    const wrong={...plan,columns:{...columns,...extra}};
    assert.throws(()=>inspectReturnSource(source,{readPlan:wrong}),{code:'source_read_plan_field_conflict'});
    assert(codes(review(withPlan(source,wrong))).includes('source_read_plan_field_conflict'));
  }
  for (const [from,to,code] of [[name,'合成另一纳税人','vat_form_scope_unverified'],
    ['9月1日至2026年9月30日','8月1日至2026年8月31日','vat_form_period_mismatch'],
    ['9月30日','9月18日','vat_form_scope_unverified']]) {
    const bad=original(body.replace(from,to));
    for (const bundle of [[bad],withPlan(bad,planFor(bad,columns,3))]) assert(codes(review(bundle)).includes(code));
  }
  const transposed=original(body.replace(header,'纳税人名称（公章）,税款所属时间,金额单位\n'+name+',2026年9月,元').replace('本月数（元）','本月数'));
  const joined=original(body.replace(header,'纳税人名称（公章）：'+name+'税款所属时间：2026年9月'));
  for (const [sample,n] of [[transposed,3],[joined,2]]) {
    assert.deepEqual(review([sample]).issues,[]);
    assert.deepEqual(review(withPlan(sample,planFor(sample,columns,n))).issues,[]);
  }
  const unclear=original(body.split('\n').slice(2).join('\n').replace('受托申报机构名称,申报月份','甲列,乙列'));
  const proposed=planFor(unclear,{...columns,taxpayerName:1,period:2},1);
  assert.throws(()=>inspectReturnSource(unclear,{readPlan:proposed}),{code:'source_read_plan_field_unproved'});
  const corroborated=original(body.replace('受托申报机构名称,申报月份','原件甲列,原件乙列')
    .replaceAll('合成代理机构,2026-10',name+','+period));
  assert.deepEqual(review(withPlan(corroborated,planFor(corroborated,{...columns,taxpayerName:1,period:2},3))).issues,[]);
});

test('表内项目分组及表尾抬头共同支持重排的 CSV，本月与累计不可互换',()=>{
  const body=['项目,行次,一般项目,,即征即退项目,,计价单位',',,本年累计,当月申报数,本月数,本年累计,',
    ...items.map(([line,item,amount])=>[item,line,170,amount,0,80,'元'].join(',')),
    '税款所属时间,2026-09-01至2026-09-30','纳税人名称（公章）,'+name].join('\n');
  const source=original(body), columns={item:1,line:2,generalYtd:3,generalCurrent:4,refundCurrent:5,refundYtd:6};
  assert.deepEqual(review([source]).issues,[]);
  assert.deepEqual(review(withPlan(source,planFor(source,columns,2))).issues,[]);
  const swap=planFor(source,{...columns,generalYtd:4,generalCurrent:3},2);
  assert.throws(()=>inspectReturnSource(source,{readPlan:swap}),{code:'source_read_plan_field_conflict'});
});

test('文本 PDF 核验表格以外的页首、页脚和侧边金额单位，保留原页位置',()=>{
  for (const [x,y,angle,unit] of [[550,570,0,'万元'],[25,40,0,'万元'],[799,110,90,'万元'],[770,208,-90,'万元'],[25,40,0,'元']]) {
    const source=pdfSource([{name,id:taxpayerId,rows:pdfRows,margin:[[x,y,angle,'单位：'+unit]]}]);
    const plan=planFor(source,pdfColumns,2);
    if (unit==='元') assert.equal(inspectReturnSource(source,{readPlan:plan}).planValidated,true);
    else assert.throws(()=>inspectReturnSource(source,{readPlan:plan}),{code:'vat_form_amount_scope_unverified'});
    for (const sources of [[source],withPlan(source,plan)]) {
      const result=review(sources);
      if (unit==='元') assert.deepEqual(result.issues,[]);
      else assert.match(result.issues.find(i=>i.code==='vat_form_amount_scope_unverified')?.location ?? '',/第1页/);
    }
    if (y===40 && unit==='万元') {
      const footer=unitPosition(5,1,'table','metadata');
      const anchored={...plan,moneyUnits:[footer]};
      assert.equal(inspectReturnSource(source,{readPlan:anchored}).planValidated,true);
      const gap=review(withPlan(source,anchored)).issues.find(i=>i.location==='本期应纳 / 第24栏');
      assert.deepEqual([gap?.actual,gap?.expected],['2000','20000000']);
      const wrongArea={...plan,moneyUnits:[{...footer,area:'body'}]};
      assert.throws(()=>inspectReturnSource(source,{readPlan:wrongArea}),{code:'vat_form_amount_scope_unverified'});
    }
  }
});

test('PDF 无表封面须从原件明确指向申报页，错页与其他报表的单位不可跨用',()=>{
  const page={name,id:taxpayerId,rows:pdfRows};
  const cases=[
    ['本文件第二页《增值税及附加税费申报表》金额单位：万元',true],
    ['本文件第一页《增值税及附加税费申报表》金额单位：万元',false],
    ['本文件第二页《合成销售统计表》金额单位：万元',false],
  ];
  for (const [cover,matches] of cases) {
    const source=pdfSource([{cover},page]),layout=inspectReturnSource(source);
    const printed=layout.rows.find(r=>r.page===1 && r.area==='metadata' && r.row===1);
    assert.ok(printed,'原件布局需列出封面的第 1 行');
    const position={table:printed.table,area:printed.area,row:printed.row,column:1,appliesTo:'table'};
    const plan={...planFor(source,pdfColumns,2),moneyUnits:[position]};
    if (matches) {
      assert.equal(inspectReturnSource(source,{readPlan:plan}).planValidated,true);
      const ledger={currentMinor:'20000000',openingMinor:'-1000000',paidMinor:'20000000',closingMinor:'-1000000'};
      assert.deepEqual(reconcileLedger(withPlan(source,plan),ledger).issues,[]);
    } else {
      assert.throws(()=>inspectReturnSource(source,{readPlan:plan}),{code:'vat_form_amount_scope_unverified'});
      assert(codes(review(withPlan(source,plan))).includes('vat_form_amount_scope_unverified'));
    }
  }
});
