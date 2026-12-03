export const name='合成公司',period='2026-09';
export const items=[['24','应纳税额合计','20'],['25','期初未缴税额','-1'],['26','实收出口开具专用缴款书退税额','0'],
  ['27','本期已缴税额','20'],['32','期末未缴税额','-1']];
export const formWithoutUnit=['纳税人名称,所属期,栏次,项目,一般项目本月数',...items.map(row=>[name,period,...row].join(','))].join('\n');
export const form=formWithoutUnit.replace('一般项目本月数','一般项目本月数（元）');
export const preparerFormColumns={line:1,generalYtd:2,item:3,generalCurrent:4,refundCurrent:5,refundYtd:6,taxpayerName:7,period:8};

// 填表人后的空格、独立单位说明及两个本月栏均保留实际物理位置。
export function formWithPreparer({enterprise=name,month=period,amounts,unit}) {
  const header='栏次,一般项目本年累计,项目,一般项目本月数,即征即退项目本月数（元）,即征即退项目本年累计,纳税人名称,税款所属期,币种';
  const rows=items.map(([line,title],i)=>[line,'8'+line+'.91',title,amounts[i],'0.00',line+'.30',enterprise,month,'人民币'].join(','));
  return [header,...rows,'填表人,,一般项目本月数以'+unit+'列示'].join('\n');
}
export const paper='税种,核对项目,申报栏次,申报金额,账载项目,账载金额\n'+[
  ['本期应纳',24,20],['期初未缴',25,-1],['本期已缴',27,20],['期末未缴',32,-1],
].map(([label,line,n])=>['增值税',label,line,n,label,n].join(',')).join('\n');
export const vatLedger={currentMinor:'2000',openingMinor:'-100',paidMinor:'2000',closingMinor:'-100'};
