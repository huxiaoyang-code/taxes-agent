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
import {name,period,paper,vatLedger,items} from './helpers/return-read-fixture.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const taxpayerId='SYNTHETICVAT9001', expectedValues={24:'2000',25:'-100',26:'0',27:'2000',32:'-100'};
const csvCols={period:1,item:2,generalYtd:3,refundCurrent:4,taxpayerName:5,generalCurrent:6,line:7,refundYtd:8,taxpayerId:9};
const csvHeader='归属月份,申报项目说明,一般项目本年累计,即征即退项目本月数,填报单位,一般项目当月申报数,申报序号,即征即退项目本年累计,纳税人识别号';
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
function review(sources,files=[{name:'税费底稿.csv',bytes:Buffer.from(paper)}]) {
  return reviewDeliveryVat({period,enterpriseName:name,taxpayerId,vatLedger,sources,files});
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

test('本机 CLI 对原件位置计划给出验证回执，文件变更后给出稳定错误码',t=>{
  const dir=mkdtempSync(join(tmpdir(),'synthetic-vat-reader-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const source=original(csvBody), sourcePath=join(dir,'合成税表.csv'), planPath=sourcePath+'.read-plan.json';
  writeFileSync(sourcePath,source.bytes);
  writeFileSync(planPath,JSON.stringify(planFor(source)));
  const entry=fileURLToPath(new URL('../server/source-read.mjs',import.meta.url)), db=join(dir,'unused.sqlite');
  const invoke=()=>spawnSync(process.execPath,[entry,'--kind','vat','--source',sourcePath,'--plan',planPath,'--limit','2'],{
    env:{...process.env,FINANCE_SOURCE_ROOT:dir,FINANCE_DATABASE_PATH:db},encoding:'utf8',windowsHide:true});
  const ok=invoke();
  assert.equal(ok.status,0,ok.stderr);
  const view=JSON.parse(ok.stdout);
  assert.deepEqual([view.planValidated,view.sourceSha256,view.rows.length],[true,digest(source.bytes),2]);
  for (const privateValue of [name,taxpayerId,'LOCAL_ONLY_RETURN_HEADING','归属月份']) assert(!ok.stdout.includes(privateValue));
  writeFileSync(sourcePath,csvBody+'\n');
  const stale=invoke();
  assert.equal(stale.status,3);
  assert.equal(JSON.parse(stale.stderr).code,'source_read_plan_source_changed');
  assert(!existsSync(db));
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

function pdfSource(pages) {
  const python=process.env.FINANCE_PYTHON_PATH || (process.platform==='win32'?'python':'python3');
  const fixture=fileURLToPath(new URL('./helpers/return-read-pdf-fixture.py',import.meta.url));
  const run=spawnSync(python,['-E','-P',fixture],{input:Buffer.from(JSON.stringify(pages)),windowsHide:true});
  assert.equal(run.status,0,run.stderr.toString());
  return original(run.stdout,'.pdf');
}
test('文本 PDF 在同一原表的合并项目、两级表头和原页坐标重新取数',()=>{
  const pdfRows=items.map(([line,item,amount],i)=>['税款',item,line,'0',(80+i).toString(),(170+i).toString(),amount]);
  const page={name,id:taxpayerId,rows:pdfRows};
  const source=pdfSource([page]);
  const columns={item:1,line:3,refundCurrent:4,refundYtd:5,generalYtd:6,generalCurrent:7};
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
  for (const unit of ['万元','分','USD','']) evaluate(body.replace(',元\n',','+unit+'\n'),'vat_form_amount_scope_unverified');
  for (const headerName of ['金额单位（请填写）','附加栏']) {
    evaluate(body.replace('金额计量单位',headerName).replace(',元\n',',万元\n'),'vat_form_amount_scope_unverified');
  }
  evaluate(body+'\n金额单位：万元','vat_form_amount_scope_unverified');
  evaluate(body.replace(name+',20,',name+',20万元,'),'vat_form_amount_scope_unverified');
  evaluate(body.replace('应纳税额合计','上期应纳税额合计'),'vat_form_field_unverified');
  evaluate(body.replace('期末未缴税额','期末未缴税额调整差额'),'vat_form_field_unverified');
});

test('受托方和办理月可与纳税人及税款所属期并列，位置计划不能覆盖原件角色',()=>{
  const roles='受托申报机构名称,申报月份,栏次,表内项目,一般项目本月数';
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
  const transposed=original(body.replace(header,'纳税人名称（公章）,税款所属时间,金额单位\n'+name+',2026年9月,元'));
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
  const rows=items.map(([line,item,amount],i)=>['税款',item,line,'0',String(80+i),String(170+i),amount]);
  const columns={item:1,line:3,refundCurrent:4,refundYtd:5,generalYtd:6,generalCurrent:7};
  for (const [x,y,angle,unit] of [[550,570,0,'万元'],[25,40,0,'万元'],[799,110,90,'万元'],[770,208,-90,'万元'],[25,40,0,'元']]) {
    const source=pdfSource([{name,id:taxpayerId,rows,margin:[[x,y,angle,'单位：'+unit]]}]);
    const plan=planFor(source,columns,2);
    if (unit==='元') assert.equal(inspectReturnSource(source,{readPlan:plan}).planValidated,true);
    else assert.throws(()=>inspectReturnSource(source,{readPlan:plan}),{code:'vat_form_amount_scope_unverified'});
    for (const sources of [[source],withPlan(source,plan)]) {
      const result=review(sources);
      if (unit==='元') assert.deepEqual(result.issues,[]);
      else assert.match(result.issues.find(i=>i.code==='vat_form_amount_scope_unverified')?.location ?? '',/第1页/);
    }
  }
});
