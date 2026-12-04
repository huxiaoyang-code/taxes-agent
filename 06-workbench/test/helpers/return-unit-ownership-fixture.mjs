import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {items,preparerFormColumns} from './return-read-fixture.mjs';

const scopeIssue='vat_form_amount_scope_unverified';
const position=(row,column,appliesTo)=>({table:1,area:'body',row,column,appliesTo});
const asCsv=rows=>Buffer.from(rows.join('\r\n')+'\r\n');
const inWan=yuan=>(Number(yuan)/10000).toFixed(6);

export function noteUnitCases({enterprise,month,amounts}) {
  const columns={taxpayerName:1,period:2,generalCurrent:3,item:4,refundCurrent:5,refundYtd:6,line:7,generalYtd:8};
  const printed=['纳税人名称,税款所属期,一般项目本月数,项目,即征即退项目本月数,即征即退项目本年累计,栏次,一般项目本年累计,币种',
    ...items.map(([line,item],i)=>[enterprise,month,amounts[i],item,'0.00',line+'.30',line,'8'+line+'.91','人民币'].join(','))];
  const title='合成验收用增值税申报表', note='备注：本表金额均以人民币元列示，列至角分';
  function sample(label,preamble,row,column,issue) {
    return {label,extension:'.csv',bytes:asCsv([...preamble,'',...printed]),columns,headerRow:preamble.length+2,
      moneyUnits:[position(row,column,'table')],issue};
  }
  return [
    sample('冻结样式 A1 标题、A2 完整本表声明',[title,note],2,1),
    sample('资料汇总简称与实印主体互核',['合成青禾资料汇总',note],2,1,enterprise==='合成青禾器材有限公司'?undefined:scopeIssue),
    sample('通用的资料汇总标题',['资料汇总',note],2,1),
    sample('相邻抬头和完整本表声明移至 C2、C3',['',',,'+title,',,'+note],3,3),
    sample('不同措辞的完整本表声明',[title,'附注：本申报表金额均以元填列'],2,1),
    sample('受托方声明位于中性标题后',[title,'备注：受托方金额单位为元'],2,1,scopeIssue),
    sample('上期声明位于中性标题后',[title,'备注：上期金额单位为元'],2,1,scopeIssue),
    sample('受托方抬头下只写了无主语的单位',['受托方说明','金额单位：元'],2,1,scopeIssue),
    sample('上期抬头下只写了无主语的单位',['上期说明','金额单位：元'],2,1,scopeIssue),
    sample('通用文种「本表编制说明」下的本表声明',['本表编制说明',note],2,1),
    sample('已印元后 A3 又声明本表单位待确认',[title,note,'本表单位待确认'],2,1,scopeIssue),
    ...['上季度增值税申报表','去年同期增值税申报表','第三方报价单','须经审批后方可适用',
        '其他纳税人资料汇总','未注明归属的甲组','其他纳税人分部','不明来源材料汇编',
        '用途无法核实的任意标题','另一家器材有限公司增值税申报表',enterprise+'第一分公司增值税申报表',
        '增值税申报表（2025年9月）'].map(caption=>sample(caption,[caption,note],2,1,scopeIssue)),
    sample('准确企业及年月均与五笔原文吻合',[enterprise+'增值税申报表（'+month+'）',note],2,1),
    sample('条件印在独立声明之后',['本期增值税申报表',note,'须经审批后方可适用'],2,1,scopeIssue),
    sample('后段独立说明上季度的审批条件',['本期增值税申报表',note,'上季度金额须经审批后方可适用'],2,1),
    sample('后段明确将上述单位限于上季度',['本期增值税申报表',note,'以上单位仅在上季度获准后方可适用'],2,1,scopeIssue),
    sample('上一季的抬头经过填写说明后仍属上季',['上季度增值税申报表','填写说明',note],3,1,scopeIssue),
    sample('注释换行并经过两个排版标题仍属第三方',['第三方报价单','编表说明','附注',note],4,1,scopeIssue),
    sample('须经审批后方可使用的本期表仍缺批准依据',['须经审批后方可适用','本期增值税申报表','填写须知',note],4,1,scopeIssue),
    sample('本期新表的填写说明下印元',['上季度增值税申报表','本期增值税申报表','填写说明',note],4,1),
    sample('他方区域内重印通用表名',['其他纳税人资料区','增值税纳税申报表（一般纳税人适用）',note],3,1,scopeIssue),
    sample('同时限他方与上季度，只重新印出企业',['其他纳税人上季度申报资料',enterprise+'增值税申报表',note],3,1,scopeIssue),
    sample('同时限他方与上季度，只重新印出月份',['其他纳税人上季度申报资料',month+'增值税申报表',note],3,1,scopeIssue),
    sample('重新印出本企业和本月',['其他纳税人上季度申报资料',enterprise+month+'增值税申报表',note],3,1),
    sample('只限他方时实名本企业已足够',['其他纳税人资料区',enterprise+'增值税申报表',note],3,1),
    sample('只限上季时明印本月已足够',['上季度申报资料',month+'增值税申报表',note],3,1),
    sample('以下各表仍需核准，具名本期表没有批准回执',[
      '上季度资料区，以下各表须经审批后方可采用',enterprise+month+'增值税申报表',note],3,1,scopeIssue),
    sample('演示表即使照填本企业和本月也不能签出',['以下均为演示样表',enterprise+month+'增值税申报表',note],3,1,scopeIssue),
    sample('正式本期材料的正常标题',['本期申报资料',enterprise+month+'增值税申报表',note],3,1),
    sample('经过补充说明后，后置条件仍指向本表的元',[note,'补充说明','上文的金额单位须待主管核准后方可采用'],1,1,scopeIssue),
    sample('左右并列的本期、上季度分别印元和万元，计划只引本期',[
      '本期增值税申报表,上季度增值税申报表',note+',备注：本表金额均以万元列示'],2,1),
    sample('同一对表头，引用上季度的万元',[
      '本期增值税申报表,上季度增值税申报表',note+',备注：本表金额均以万元列示'],2,2,scopeIssue),
  ];
}

export function rowUnitCases({enterprise,month,amounts}) {
  const header=['栏次','一般项目本年累计','项目','一般项目本月数','即征即退项目本月数','即征即退项目本年累计','纳税人名称','税款所属期','币种'];
  function column(label,scope,value) {
    return {label,scope,values:Array.isArray(value)?value:items.map(()=>value)};
  }
  const allWan=column('各栏金额单位','table','万元'), allYuan=column('各栏金额单位','table','元');
  const currentYuan=column('一般项目本月数金额单位','generalCurrent','元');
  const currentWan=column('一般项目本月数金额单位','generalCurrent','万元');
  const refs=(col,number)=>col.values.flatMap((value,i)=>value?[position(i+2,number,col.scope)]:[]);
  function sample(label,left,right,{citation='both',heading,referenceHeading=true,printed=amounts,refund,issue}={}) {
    const labels=[...header,left.label,right.label];
    const j=refs(left,10),k=refs(right,11);
    const references={both:[...j,...k],reversed:[...j,...k].reverse(),left:j,right:k};
    const moneyUnits=[...references[citation]];
    if (heading) {
      const n=preparerFormColumns[heading];
      labels[n-1]+='（元）';
      if (referenceHeading) moneyUnits.push(position(1,n,heading));
    }
    const rows=items.map(([line,item],i)=>[line,'8'+line+'.91',item,printed[i],refund?refund[i]:'0.00',line+'.30',
      enterprise,month,'人民币',left.values[i],right.values[i]].join(','));
    return {label,bytes:asCsv([labels.join(','),...rows]),extension:'.csv',headerRow:1,columns:preparerFormColumns,moneyUnits,issue};
  }
  const firstAll=column('各栏金额单位','table',['万元','','','','']);
  const remainingCurrent=column('一般项目本月数金额单位','generalCurrent',['','元','元','元','元']);
  const sameField=values=>column('一般项目本月数金额单位','generalCurrent',values);
  const lastThree=sameField(['','','元','元','元']);
  const splitAmounts=[...amounts.slice(0,2).map(inWan),...amounts.slice(2)];
  return [
    sample('同一行 J 各栏万元、K 一般本月元均已引用',allWan,currentYuan,{issue:scopeIssue}),
    sample('打乱两列的引用顺序',allWan,currentYuan,{citation:'reversed',issue:scopeIssue}),
    sample('交换两种单位列的物理顺序',currentYuan,allWan,{issue:scopeIssue}),
    sample('只引用 J 的万元',allWan,currentYuan,{citation:'left',issue:scopeIssue}),
    sample('只引用 K 的元',allWan,currentYuan,{citation:'right',issue:scopeIssue}),
    sample('D1 另印元且也被引用',allWan,currentYuan,{heading:'generalCurrent',issue:scopeIssue}),
    sample('D1 另印元但未引用',allWan,currentYuan,{heading:'generalCurrent',referenceHeading:false,issue:scopeIssue}),
    sample('两个逐行单位均为元',allYuan,currentYuan),
    sample('两个逐行单位和金额表头均为元',allYuan,currentYuan,{heading:'generalCurrent'}),
    sample('两个逐行单位均为万元且原数已换算',allWan,currentWan,{printed:amounts.map(inWan)}),
    sample('同一行的一般累计万元和一般本月元各有列名',column('一般项目本年累计金额单位','generalYtd','万元'),currentYuan,{heading:'refundCurrent'}),
    sample('J 只管第一笔，K 只管其余四笔',firstAll,remainingCurrent,{
      printed:[inWan(amounts[0]),...amounts.slice(1)],refund:['0.00','','','','']}),
    sample('同属一般本月的两个单位列分别管辖前两笔和后三笔',sameField(['万元','万元','','','']),lastThree,
      {heading:'refundCurrent',printed:splitAmounts}),
    sample('同属一般本月的两个单位列在第三笔零值上相交',sameField(['万元','万元','万元','','']),lastThree,
      {heading:'refundCurrent',printed:splitAmounts,issue:scopeIssue}),
  ];
}

export function renderReturnPdf(pages) {
  const python=process.env.FINANCE_PYTHON_PATH || (process.platform==='win32'?'python':'python3');
  const script=fileURLToPath(new URL('./return-read-pdf-fixture.py',import.meta.url));
  const run=spawnSync(python,['-E','-P',script],{input:Buffer.from(JSON.stringify(pages)),windowsHide:true});
  assert.equal(run.status,0,run.stderr?.toString() ?? run.error?.message);
  return run.stdout;
}

export function mergedUnitCases({enterprise,amounts,taxpayerId}) {
  const columns={item:1,line:3,refundCurrent:4,refundYtd:5,generalYtd:6,generalCurrent:7};
  const moneyUnits=[position(3,8,'table'),position(5,9,'generalCurrent')];
  function sample(label,end,unit,issue) {
    const rows=items.map(([line,item],i)=>['税款',item,line,i<2?'0.00':'',line+'.30','8'+line+'.91',
      i<2 && unit==='万元'?inWan(amounts[i]):amounts[i]]);
    const unitColumns=[
      {label:'各栏金额单位',values:[unit,'','','',''],span:[3,end]},
      {label:'一般项目本月数金额单位',values:['','','元','',''],span:[5,7],width:112},
    ];
    return {label,bytes:renderReturnPdf([{name:enterprise,id:taxpayerId,rows,unitColumns}]),extension:'.pdf',
      headerRow:2,columns,moneyUnits,issue};
  }
  return [
    sample('H3:H5 与 I5:I7 只在第 5 行的零值上冲突',5,'万元',scopeIssue),
    sample('缩短 H3:H4 后与 I5:I7 没有共同行',4,'万元'),
    sample('H3:H5 与 I5:I7 的交点均为元',5,'元'),
  ];
}
