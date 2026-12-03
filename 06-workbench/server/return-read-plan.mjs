// 申报原表的位置计划只选表、表头和列。所属期、主体、全部栏次及金额均由本机从原件取数。
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readCsvRecords} from './bank-import.mjs';
import {parseMoney} from './money.mjs';
import {describeReadLayout,readPlanColumns,readPlanError,readPlanRow,sourceReadDigest,validateReadPlan} from './source-read-plan.mjs';

export const returnLines = [
  ['24', '本期应纳', 'currentMinor', /应纳税额合计|本期应纳/],
  ['25', '期初未缴', 'openingMinor', /期初未缴/],
  ['26', '出口退税', null, /实收出口.*退税额|出口退税/],
  ['27', '本期已缴', 'paidMinor', /本期已缴/],
  ['32', '期末未缴', 'closingMinor', /期末未缴/],
];
export const normalizeReturnText = value => String(value ?? '').normalize('NFKC').replace(/\s/g,'');
export const isNamedReturn = name => /增值税.*申报|申报.*增值税|申报原表/iu.test(name ?? '');
const norm = normalizeReturnText;
const fields = ['taxpayerName','period','line','item','generalCurrent','generalYtd','refundCurrent','refundYtd','taxpayerId'];
const amounts = ['generalCurrent','generalYtd','refundCurrent','refundYtd'];
const headerNames = new Map(Object.entries({
  '纳税人名称':'taxpayerName','企业名称':'taxpayerName','纳税人识别号':'taxpayerId','统一社会信用代码':'taxpayerId',
  '所属期':'period','税款所属期':'period','栏次':'line','行次':'line','项目':'item','表内项目':'item',
}));
const sourceNumber = value => /^(\d+)(?:=.+)?$/u.exec(norm(value))?.[1];
const month = /^\d{4}-(?:0[1-9]|1[0-2])$/u;
const emptyAmount=value=>['','—','——','--'].includes(norm(value));
const applicableTitles = value => returnLines.filter(line => line[3].test(norm(value)));
export function returnMinor(value) {
  const text=norm(value);
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/u.test(text)) return null;
  const n=parseMoney(text.replaceAll(',',''),{allowEmpty:false,allowNegative:true,maxCents:null});
  return n.ok && !n.subCent ? n.cents.toString() : null;
}

function classify(value) {
  const name=norm(value);
  if (fields.includes(name)) return name;
  if (headerNames.has(name)) return headerNames.get(name);
  if (/^(?:上期|上月|上年|上次|前期|历史|比较|原申报|更正前).*(?:所属期|期间|月份)$/u.test(name) ||
      /^(?:申报|填表|打印|受理|缴款)(?:日期|时间)$/u.test(name)) return 'otherPeriod';
  if (/^(?:购买方|销售方|对方|代理|供应商|客户|代办|扣缴义务人).*(?:名称|单位|税号|识别号|信用代码)$/u.test(name)) return 'otherParty';
  if (/^(?:备注|填表人|经办人|说明)$/u.test(name)) return 'annotation';
  const label=name.replace(/[()/:·、_\-]/gu,'').replace(/(?:人民币)?元$/u,'');
  const group=/(?:一般计税项目|一般项目|普通项目|一般计税|即征即退(?:项目)?)/u.exec(label)?.[0];
  const basis=group ? label.replace(group,'') : label;
  const current=/^(?:本月|当月|本期)(?:申报|发生)?(?:数|额|金额)?$/u.test(basis);
  const year=/^(?:(?:本年|年)(?:度)?)?累计(?:申报|发生)?(?:数|额|金额)?$/u.test(basis);
  if (group) {
    const refund=group.startsWith('即征即退');
    if (!basis) return refund ? 'refundGroup' : 'generalGroup';
    if (current) return refund ? 'refundCurrent' : 'generalCurrent';
    if (year) return refund ? 'refundYtd' : 'generalYtd';
    return 'ambiguousAmount';
  }
  if (current) return 'currentColumn';
  if (year) return 'yearColumn';
  if (/累计|本月数|本期数/u.test(label)) return 'ambiguousAmount';
}

function sourceLayout(source,timeLeft,readPlan,inspect=false) {
  const sha256=sourceReadDigest(source.bytes);
  if (source.sha256 !== undefined && source.sha256 !== sha256) throw readPlanError('source_read_plan_source_changed');
  if (readPlan !== undefined) validateReadPlan(readPlan,{kind:'vat',sha256});
  const extension=String(source.extension).toLowerCase().replace(/^\./u,'');
  if (extension==='csv') {
    let text,rows;
    try {
      text=new TextDecoder('utf-8',{fatal:true}).decode(source.bytes);
      const {records,errors}=readCsvRecords(text,{limits:{maxBytes:32*1024*1024,maxRows:100000,maxColumns:256,maxErrors:1}});
      if (errors.length) throw readPlanError('source_read_plan_csv_invalid');
      rows=records.filter(r=>r.cells.some(c=>c.trim())).map(({cells,line})=>({cells,location:{row:line}}));
    } catch {
      if (inspect || readPlan!==undefined || isNamedReturn(source.name) || /一般项目|即征即退/u.test(text ?? ''))
        throw readPlanError('source_read_plan_csv_invalid');
      rows=[];
    }
    return {sha256,tables:[{rows}]};
  }
  if (extension!=='pdf') throw readPlanError('vat_original_format_unsupported');
  const reader=fileURLToPath(new URL('./delivery-vat-pdf.py',import.meta.url));
  const run=spawnSync(process.env.FINANCE_PYTHON_PATH || (process.platform==='win32'?'python':'python3'),
    ['-E','-P',reader],{input:source.bytes,timeout:Math.max(1,Math.min(20000,timeLeft)),maxBuffer:8*1024*1024,windowsHide:true});
  if (run.status!==0) throw readPlanError('vat_original_reader_unavailable');
  const {tables,incomplete}=JSON.parse(run.stdout.toString('utf8'));
  if (incomplete && (inspect || readPlan!==undefined || isNamedReturn(source.name) || tables.some(t=>t.scope.generalForm)))
    throw readPlanError('vat_form_page_unverified');
  return {sha256,tables};
}

// 分组表头使用原 PDF 矩形的跨度。每个“本月数”/“本年累计”只继承实际覆盖它的父格。
function headerAt(table,index) {
  const row=table.rows[index], upper=table.rows[index-1];
  const cells=[...row.cells], ends={...row.mergedColumnEnds};
  const grouped=upper?.cells.some(value=>['generalGroup','refundGroup'].includes(classify(value))) &&
    cells.some(value=>['currentColumn','yearColumn'].includes(classify(value)));
  if (grouped) {
    for (const [column,label] of upper.cells.entries()) {
      if (!norm(label)) continue;
      const end=upper.mergedColumnEnds?.[column] ?? column;
      if (['generalGroup','refundGroup'].includes(classify(label))) {
        for (let j=column; j<=end; j++) if (norm(cells[j])) cells[j]=norm(label)+'/'+norm(cells[j]);
      } else if (!norm(cells[column])) {
        cells[column]=label;
        ends[column]=end;
      }
    }
  }
  return {cells,ends,grouped};
}

function possibleHeaders(tables) {
  const found=[];
  for (const [t,table] of tables.entries()) {
    if (table.scope && !table.scope.generalForm) continue;
    for (let i=0; i<table.rows.length; i++) {
      const {cells}=headerAt(table,i);
      if (cells.some(c=>amounts.includes(classify(c))) && cells.some(c=>['line','item'].includes(classify(c))))
        found.push({table:t+1,headerRow:table.rows[i].location.row});
    }
  }
  return found;
}

function hasReturnData(row) {
  return row.cells.some(cell=>returnLines.some(line=>line[0]===sourceNumber(cell))) &&
    row.cells.some(cell=>applicableTitles(cell).length>0);
}

function preambleScope(rows,planned) {
  const scope={};
  for (const row of rows) {
    const printed=row.cells.map(norm).filter(Boolean);
    for (let pos=0; pos<printed.length; pos++) {
      const [,label,inline]=/^([^:=]*)(?:[:=](.*))?$/u.exec(printed[pos]), field=headerNames.get(label);
      const isScope=['taxpayerName','taxpayerId','period'].includes(field);
      const isUnit=['单位','金额单位','计量单位','币种'].includes(label);
      if (!isScope && !isUnit) {
        if (planned && (printed.length>1 || !/\p{L}/u.test(printed[pos]))) throw readPlanError('source_read_plan_skipped_data');
        continue;
      }
      const value=inline || printed[++pos];
      if (!value) throw readPlanError('vat_form_scope_unverified');
      if (isUnit) {
        if (!/^(?:人民币|人民币元|元(?:\(列至角分\))?|CNY|RMB)$/iu.test(value)) throw readPlanError('vat_form_amount_scope_unverified');
      } else {
        if (scope[field] && value!==scope[field]) throw readPlanError('vat_form_scope_unverified');
        scope[field]=value;
      }
    }
  }
  return scope;
}

function readRows(tables,readPlan) {
  const candidates=possibleHeaders(tables);
  if (!candidates.length && !readPlan) {
    if (tables.some(t=>t.scope?.generalForm || (t.rows.some(hasReturnData) && t.rows.some(r=>r.cells.some(c=>amounts.includes(classify(c)))))))
      throw readPlanError('vat_form_header_unverified');
    return null;
  }
  const selection=readPlan ?? candidates[0];
  if (candidates.some(c=>c.table!==selection.table || c.headerRow!==selection.headerRow))
    throw readPlanError('source_read_plan_header_ambiguous');
  const table=tables[selection.table-1], row=readPlanRow(tables,selection);
  const index=table.rows.indexOf(row), {cells,ends,grouped}=headerAt(table,index);
  if (tables.some(t=>(t===table?t.rows.slice(0,index):t.rows).some(hasReturnData)))
    throw readPlanError('source_read_plan_header_ambiguous');
  if ((table.scope && !table.scope.generalForm) || table.scope?.conflict ||
      table.rows.slice(0,index).some(r=>r.cells.some(c=>norm(c).includes('小规模纳税人适用'))))
    throw readPlanError('vat_form_scope_unverified');
  if (table.scope?.unitConflict) throw readPlanError('vat_form_amount_scope_unverified');
  const scope=table.scope ?? preambleScope(table.rows.slice(0,grouped?index-1:index),Boolean(readPlan));
  const known=cells.map(classify);
  const columns=readPlan?.columns ?? Object.fromEntries(known.flatMap((field,i)=>fields.includes(field)?[[field,i+1]]:[]));
  const required=['line','item','generalCurrent'];
  for (const field of ['taxpayerName','period']) if (!scope[field]) required.push(field);
  readPlanColumns({columns},cells,{fields,required,classify});
  for (const field of amounts) {
    if (columns[field] && known[columns[field]-1]!==field) throw readPlanError('vat_form_amount_scope_unverified');
  }
  if (known.some(field=>['ambiguousAmount','generalGroup','refundGroup','currentColumn','yearColumn'].includes(field)))
    throw readPlanError('vat_form_amount_scope_unverified');
  const itemColumn=columns.item-1, itemEnd=ends[itemColumn] ?? itemColumn;
  const used=new Set(Object.values(columns).map(column=>column-1));
  for (let col=itemColumn; col<=itemEnd; col++) used.add(col);
  const rows=[];
  for (const data of table.rows.slice(index+1)) {
    const raw=data.cells, line=sourceNumber(raw[columns.line-1]);
    const item=raw.slice(itemColumn,itemEnd+1).map(norm).join('');
    if (!line) {
      if (applicableTitles(item).length && norm(raw[columns.generalCurrent-1])) throw readPlanError('vat_form_field_unverified');
      continue;
    }
    const target=returnLines.some(def=>def[0]===line);
    if (target && raw.some((value,i)=>!used.has(i) && returnMinor(value)!==null))
      throw readPlanError('vat_form_amount_scope_unverified');
    if (readPlan && target && raw.some((value,i)=>!used.has(i) && !known[i] &&
        (month.test(norm(value)) || (columns.taxpayerName && !known[columns.taxpayerName-1] && /\p{L}/u.test(norm(value))))))
      throw readPlanError('source_read_plan_field_unproved');
    const result={line,item,columns,location:{...data.location,column:columns.generalCurrent}};
    for (const field of ['taxpayerName','period','taxpayerId']) {
      const value=columns[field] ? norm(raw[columns[field]-1]) : undefined;
      if (value!==undefined && scope[field] && value!==norm(scope[field])) throw readPlanError('vat_form_scope_unverified');
      result[field]=value ?? norm(scope[field]);
    }
    for (const field of amounts) if (columns[field]) {
      if (columns[field]>raw.length) throw readPlanError('vat_form_field_unverified');
      result[field]=raw[columns[field]-1];
    }
    result.taxIdPrinted=Boolean(columns.taxpayerId || scope.taxIdPrinted || scope.taxpayerId);
    if (readPlan && (!result.taxpayerName || !month.test(result.period) || (result.taxIdPrinted && !/^[a-z0-9]+$/iu.test(result.taxpayerId))))
      throw readPlanError('vat_form_scope_unverified');
    rows.push(result);
  }
  return rows;
}

export function returnValues(rows) {
  const values={}, findings=[];
  for (const [number] of returnLines) {
    const matches=rows.filter(row=>row.line===number), row=matches[0];
    const titles=row ? applicableTitles(row.item) : [];
    const amount=returnMinor(row?.generalCurrent);
    let field;
    if (matches.length!==1) field='line';
    else if (titles.length!==1 || titles[0][0]!==number) field='item';
    else if (amount===null) field='generalCurrent';
    else field=['generalYtd','refundYtd'].find(key=>!emptyAmount(row[key]) && returnMinor(row[key])===null);
    if (field) findings.push({code:'vat_form_field_unverified',number,location:row&&{...row.location,column:row.columns[field]}});
    else values[number]=amount;
  }
  for (const row of rows) {
    if (!emptyAmount(row.refundCurrent) && returnMinor(row.refundCurrent)!=='0')
      findings.push({code:'vat_other_tax_scope_requires_review',number:row.line,location:{...row.location,column:row.columns.refundCurrent}});
  }
  return {values,findings};
}

export function readReturnOriginal(source,{readPlan,timeLeft=20000}={}) {
  const {tables}=sourceLayout(source,timeLeft,readPlan);
  return readRows(tables,readPlan);
}

export function inspectReturnSource(source,{offset,limit,readPlan}={}) {
  const {tables,sha256}=sourceLayout(source,20000,readPlan,true);
  if (readPlan!==undefined) {
    const rows=readRows(tables,readPlan);
    const byScope=new Map();
    for (const row of rows) {
      const key=JSON.stringify([row.taxpayerName,row.period,row.taxpayerId]);
      if (!byScope.has(key)) byScope.set(key,[]);
      byScope.get(key).push(row);
    }
    if (!byScope.size || [...byScope.values()].some(group=>returnValues(group).findings.some(f=>f.code==='vat_form_field_unverified')))
      throw readPlanError('vat_form_field_unverified');
  }
  return {...describeReadLayout(tables,{kind:'vat',sha256,classify,offset,limit}),...(readPlan!==undefined&&{planValidated:true})};
}
