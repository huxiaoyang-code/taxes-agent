import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import ExcelJS from 'exceljs';
import {reviewInventory} from '../server/delivery-stock-review.mjs';
import {inspectInvoiceSource} from '../server/invoice-read-plan.mjs';

const csv=(name,rows)=>({name,bytes:Buffer.from(rows.map(r=>r.join(',')).join('\n'))});
const h=['商品编码','品名','规格','单位','期初数量','期初金额','购入数量','购入金额','发出数量','出库成本','期末数量','期末金额'];
const opening=csv('分商品期初库存.csv',[h.slice(0,6),['X','商品','X','件',10,100],['Y','商品','Y','件',10,100]]);
const indexHeader=['类型','票号','票内行序','规格','单位','数量','金额','库存工作表','库存行号','映射方式','归属理由'];
const ix=rows=>csv('业务票行归属.csv',[indexHeader,...rows]);
const exactMap=[['销项','I01',1,'X','件',2,88,'货品',2,'精确匹配',''],['销项','I01',2,'Y','件',1,55,'货品',3,'精确匹配','']];
const count=(r,code)=>r.issues.filter(i=>i.code===code).length;
async function workbook() {
  const wb=new ExcelJS.Workbook();
  wb.addWorksheet('货品').addRows([h,['X','商品','X','件',10,100,0,0,2,20,8,80],['Y','商品','Y','件',10,100,0,0,1,10,9,90]]);
  return {name:'库存.xlsx',bytes:Buffer.from(await wb.xlsx.writeBuffer())};
}

const planHeaders=['PRIVATE-行次','数量','购方识别号','PRIVATE-计量栏','不含税金额','发票号码','商品名称','规格型号','单价','销方识别号','购方名称','销方名称','税额','价税合计','开票日期'];
const planColumns={line:1,quantity:2,buyerKey:3,unit:4,net:5,number:6,product:7,spec:8,unitPrice:9,sellerKey:10,buyerName:11,sellerName:12,tax:13,gross:14,date:15};
const plannedSaleRows=[
  [12,2,'PRIVATE-BUY','件',88,'PRIVATE-I01','商品','X',44,'PRIVATE-SELL','合成购方','合成销方',11.44,99.44,'2026-09-06'],
  [7,1,'PRIVATE-BUY','件',55,'PRIVATE-I01','商品','Y',55,'PRIVATE-SELL','合成购方','合成销方',7.15,62.15,'2026-09-07'],
];
const sidecar=(file,plan)=>({name:file.name+'.read-plan.json',bytes:Buffer.from(JSON.stringify(plan))});
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
async function plannedSale({rows=plannedSaleRows,columns=planColumns,changePlan,extra=[],bound,xlsx=false}={}) {
  const tables=[['PRIVATE-票行清单'],['导出日期','2026-10-02'],planHeaders,...rows];
  let file;
  if (xlsx) {
    const book=new ExcelJS.Workbook();
    book.addWorksheet('封面').addRow(['PRIVATE-封面']);
    book.addWorksheet('PRIVATE-逐票明细').addRows(tables);
    file={name:'原件/2026-09销项发票.xlsx',bytes:Buffer.from(await book.xlsx.writeBuffer())};
  } else file=csv('原件/2026-09销项发票.csv',tables);
  const readPlan={kind:'invoice-lines',sourceSha256:sha(file.bytes),table:xlsx?2:1,headerRow:3,columns:{...columns}};
  changePlan?.(readPlan);
  const mapping=ix(exactMap.map((r,i)=>Object.assign([...r],{1:'PRIVATE-I01',2:i===0?12:7})));
  const result=reviewInventory({files:[await workbook(),mapping],sources:[{...opening,name:'2026-09期初库存.csv'},file,sidecar(file,readPlan),...extra],
    inventoryMinor:{closing:17000,purchaseBuyer:bound??{name:'合成销方',taxpayerId:'PRIVATE-SELL'}},period:'2026-09'});
  return {result,file,readPlan};
}
test('两种票面明细原件按坐标核对实际票内行、数量、单价及金额，销售价与出库成本分别取据',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'invoice-lines-read-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for (const xlsx of [false,true]) {
    const {result,file,readPlan}=await plannedSale({xlsx});
    assert.deepEqual(result.issues,[]);
    assert.equal(result.coverage.invoiceOriginalLines,2);
    assert.equal(result.coverage.invoiceLinksChecked,2);
    assert.equal(result.coverage.endingMinor,'17000');
    const parsed=inspectInvoiceSource({bytes:file.bytes,extension:xlsx?'.xlsx':'.csv'}, {kind:'invoice-lines',readPlan});
    assert.equal(parsed.planValidated,true);
    assert.equal(parsed.rows.find(r=>r.table===readPlan.table&&r.row===3).cells[8].type,'unitPrice');
    assert.doesNotMatch(JSON.stringify(parsed),/PRIVATE|合成购方|合成销方|99\.44|62\.15|2026-09-06|逐票明细/u);
    const path=join(dir,'PRIVATE.'+(xlsx?'xlsx':'csv')),attached=path+'.read-plan.json';
    writeFileSync(path,file.bytes);writeFileSync(attached,JSON.stringify(readPlan));
    const child=spawnSync(process.execPath,[fileURLToPath(new URL('../server/source-read.mjs',import.meta.url)),
      '--kind','invoice-lines','--source',path,'--plan',attached],{encoding:'utf8',env:{...process.env,FINANCE_SOURCE_ROOT:dir}});
    assert.equal(child.status,0,child.stderr);assert.deepEqual(JSON.parse(child.stdout),parsed);
  }
});
test('原票坐标互换、跨主体、单价或价税不符、过期计划逐项阻挡，能核实的其他票行继续',async()=>{
  for (const [a,b] of [['quantity','unitPrice'],['line','quantity'],['sellerKey','buyerKey'],['sellerName','buyerName'],['net','tax']]) {
    const cols={...planColumns};[cols[a],cols[b]]=[cols[b],cols[a]];
    const {result}=await plannedSale({columns:cols});
    assert.equal(count(result,'source_read_plan_field_conflict'),1);
    assert.equal(result.coverage.invoiceLinksChecked,0);
  }
  for(const [field,value,code] of [['unitPrice',41,'inventory_invoice_price_amount_unverified'],['gross',100,'inventory_invoice_total_unverified'],
    ['line','','inventory_invoice_line_invalid'],['sellerKey','PRIVATE-OTHER','inventory_invoice_identity_unverified'],
    ['buyerKey','PRIVATE-SELL','inventory_invoice_identity_unverified']]){
    const rows=structuredClone(plannedSaleRows);rows[0][planColumns[field]-1]=value;
    const {result}=await plannedSale({rows});
    assert.equal(count(result,code),1);
    assert.equal(result.issues.find(i=>i.code===code).location.row,4);
    assert.equal(result.coverage.invoiceLinksChecked,1);
  }
  const crossed=await plannedSale({bound:{name:'合成购方',taxpayerId:'PRIVATE-BUY'}});
  assert.equal(count(crossed.result,'inventory_invoice_identity_unverified'),2);
  const changed=await plannedSale({changePlan:p=>{p.sourceSha256='d'.repeat(64);}});
  assert.equal(count(changed.result,'source_read_plan_source_changed'),1);
  assert.equal(changed.result.coverage.invoiceOriginalLines,0);
});
test('仅有位置计划或票头仍缺原票明细，票头金额和主体须从原件复算',async()=>{
  const labels=['发票号码','开票日期','销方识别号','购方识别号','PRIVATE-净价','税额','价税合计','发票状态','购买方名称','销售方名称'];
  const base=['00009987','2026-09-05','PRIVATE-SELL','PRIVATE-BUY',80,10.4,90.4,'正常','合成购方','合成销方'];
  const run=async (row,omit=false)=>{
    const file=csv('原件/2026-09进项票头.csv',[labels,row]);
    const plan={kind:'invoice',sourceSha256:sha(file.bytes),table:1,headerRow:1,columns:{number:1,date:2,sellerKey:3,buyerKey:4,net:5,tax:6,gross:7,status:8}};
    return reviewInventory({files:[await workbook()],sources:[{...opening,name:'2026-09期初库存.csv'},...(!omit?[file]:[]),sidecar(file,plan)],
      inventoryMinor:{closing:17000,purchaseBuyer:{name:'合成购方',taxpayerId:'PRIVATE-BUY'}},period:'2026-09'});
  };
  const valid=await run(base);
  assert.equal(count(valid,'inventory_invoice_lines_missing'),1);
  assert.equal(valid.coverage.invoiceOriginalLines,0);
  assert.equal(count(await run(Object.assign([...base],{6:90.5})),'inventory_invoice_total_unverified'),1);
  assert.equal(count(await run(Object.assign([...base],{3:'PRIVATE-OTHER'})),'inventory_invoice_identity_unverified'),1);
  assert.equal(count(await run(base,true),'invoice_read_plan_original_missing'),1);
});

test('位置计划不能产生不抵扣结论；购进含税成本仍需已过账凭证及原件勾选情况',async()=>{
  const book=new ExcelJS.Workbook();
  book.addWorksheet('货品').addRows([h,['X','商品','X','件',10,100,2,113,0,0,12,213],['Y','商品','Y','件',10,100,0,0,0,0,10,100]]);
  const stock={name:'库存.xlsx',bytes:Buffer.from(await book.xlsx.writeBuffer())};
  const labels=[...planHeaders,'发票状态','是否正数发票','发票票种'];
  const source=csv('2026-09进项原票.csv',[labels,[12,2,'BUY01','件',100,'P01','*用具*水壶','X',50,'SELL01','合成采购商','合成供应商',13,113,'2026-09-01','正常','是','数电发票（普通发票）']]);
  const plan={kind:'invoice-lines',sourceSha256:sha(source.bytes),table:1,headerRow:1,columns:{...planColumns,status:16,positive:17,invoiceType:18}};
  const index=ix([['进项','P01',12,'X','件',2,100,'货品',2,'精确匹配','']]);
  const posting={voucherId:11,date:'2026-09-01',seller:'合成供应商',grossMinor:'11300',summary:'采购水壶（普通发票，税额不抵扣）'};
  const claims=csv('用途确认.csv',[['票号','勾选状态','有效抵扣税额'],['P01','已勾选',13]]);
  const run=(postings,extra=[])=>reviewInventory({files:[stock,index],sources:[{...opening,name:'2026-09期初库存.csv'},source,sidecar(source,plan),...extra],
    inventoryMinor:{closing:31300,purchasePostings:postings,purchaseBuyer:{name:'合成采购商',taxpayerId:'BUY01'}},period:'2026-09'});
  const accepted=run([posting]);assert.deepEqual(accepted.issues,[]);assert.equal(accepted.coverage.invoicePurchaseCostEvidence[0].voucherId,11);
  for (const result of [run([]),run([posting],[claims])]) {
    assert.equal(count(result,'inventory_purchase_amount_unreconciled'),1);
    assert.equal(result.coverage.invoicePurchaseCostEvidence.length,0);
  }
});

test('具名和位置交付均核整册封面、票面原单位及其他票表，不以数量单位或出库成本代替',async()=>{
  const stock=await workbook(), mapping=ix(exactMap.map((r,i)=>Object.assign([...r],{1:'PRIVATE-I01',2:i===0?12:7})));
  const unitCode='source_read_plan_unit_unsupported';
  for(const [scenario,alter,code] of [
    ['万元封面',(cover)=>{cover.mergeCells('A1:D1');cover.getCell('A1').value='全册金额及单价单位：万元';},unitCode],
    ['相反期间',(cover)=>cover.addRow(['所属期间','2026-08']),'date_outside_scope'],
    ['相反主体',(cover)=>cover.addRow(['销方识别号','ANOTHER-SELL']),'enterprise_mismatch'],
    ['补充票表',(cover)=>cover.addRows([['发票号码','金额','金额单位'],['0003',88,'万元']]),unitCode],
    ['公式原格',(cover)=>cover.addRows([['发票号码','金额','金额单位'],['0003',{formula:'40+48',result:88},'元']]),'xlsx_formula_unsupported'],
    ['打印页眉',(cover)=>{cover.headerFooter.oddFooter='&C金额单位：分';},unitCode],
    ['单价单位',(cover,sheet)=>{sheet.getCell('I1').value='单价(万元/件)';},unitCode],
    ['逐行外币',(cover,sheet)=>{sheet.getCell('P1').value='交易币种';sheet.getCell('P2').value='CNY';sheet.getCell('P3').value='USD';},unitCode],
    ['单元格显示的万元',(cover,sheet)=>{sheet.getCell('E2').numFmt='0.00"万元"';},unitCode],
    ['元和原件货物单位',(cover,sheet)=>{cover.addRows([['金额单位','人民币元'],['导出日期','2026-10-02']]);
      sheet.getCell('I1').value='单价（元/件）';sheet.getCell('E2').numFmt='[$¥-804]0.00';},null],
  ]){
    const wb=new ExcelJS.Workbook(), cover=wb.addWorksheet('Sheet1'), sheet=wb.addWorksheet('票面明细');
    const labels=[...planHeaders];labels[0]='票内行号';labels[3]='计量单位';
    sheet.addRows([labels,...plannedSaleRows]);alter(cover,sheet);
    const file={name:'原件/2026-09销项发票.xlsx',bytes:Buffer.from(await wb.xlsx.writeBuffer())};
    const plan={kind:'invoice-lines',sourceSha256:sha(file.bytes),table:2,headerRow:1,columns:{...planColumns}};
    for(const planned of [true,false]){
      const r=reviewInventory({files:[stock,mapping],sources:[{...opening,name:'2026-09期初库存.csv'},file,...(planned?[sidecar(file,plan)]:[])],
        inventoryMinor:{closing:17000,purchaseBuyer:{name:'合成销方',taxpayerId:'PRIVATE-SELL'}},period:'2026-09'});
      if(code){
        assert.ok(r.issues.some(i=>i.code===code),scenario+': '+JSON.stringify(r.issues));
        assert.equal(r.coverage.invoiceOriginalLines,0,scenario);assert.equal(r.coverage.invoiceLinksChecked,0,scenario);
      }else{
        assert.deepEqual(r.issues,[],scenario);assert.equal(r.coverage.invoiceOriginalLines,2);assert.equal(r.coverage.invoiceLinksChecked,2);
      }
    }
  }
});
