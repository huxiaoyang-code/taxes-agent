// 申报原表的位置计划只选表、表头和列。所属期、主体、全部栏次及金额均由本机从原件取数。
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readCsvRecords} from './bank-import.mjs';
import {parseMoney} from './money.mjs';
import {describeReadLayout,hasUnsupportedMoneyUnit,readPlanColumns,readPlanError,readPlanRow,sourceReadDigest,validateReadPlan} from './source-read-plan.mjs';

export const returnLines = [
  ['24', '本期应纳', 'currentMinor', /^(?:(?:本期)?应纳税额合计|本期应纳(?:税额)?)$/u],
  ['25', '期初未缴', 'openingMinor', /^期初未缴(?:税额)?$/u],
  ['26', '出口退税', null, /^(?:实收出口(?:开具专用缴款书)?退税额|出口退税(?:额)?)$/u],
  ['27', '本期已缴', 'paidMinor', /^本期已缴(?:税额)?$/u],
  ['32', '期末未缴', 'closingMinor', /^期末未缴(?:税额)?$/u],
];
export const normalizeReturnText = value => String(value ?? '').normalize('NFKC').replace(/\s/g,'');
export const isNamedReturn = name => /增值税.*申报|申报.*增值税|申报原表/iu.test(name ?? '');
const norm = normalizeReturnText;
const fields = ['taxpayerName','period','line','item','generalCurrent','generalYtd','refundCurrent','refundYtd','taxpayerId'];
const scopeFields = ['taxpayerName','period','taxpayerId'];
const amounts = ['generalCurrent','generalYtd','refundCurrent','refundYtd'];
const headerNames = new Map(Object.entries({
  '纳税人名称':'taxpayerName','企业名称':'taxpayerName','纳税人识别号':'taxpayerId','统一社会信用代码':'taxpayerId',
  '所属期':'period','税款所属期':'period','栏次':'line','行次':'line','项目':'item','表内项目':'item',
}));
const sourceNumber = value => /^(?:第)?(\d+)(?:栏|行)?(?:=[\d()+\-*/×÷]+)?$/u.exec(norm(value))?.[1];
const emptyAmount=value=>['','—','——','--'].includes(norm(value));
function applicableTitles(value) {
  const item=norm(value).replace(/^(?:税款(?:计算|缴纳)?|应纳税额计算|税额计算)[/:]?/u,'')
    .replace(/(?:\((?:多缴为负数|多缴的为负数|[\d=+\-*/×÷]+)\))+$/u,'');
  return returnLines.filter(line=>line[3].test(item));
}

// 同一税款所属期可以写为月份或完整起止日。跨月、截断的日期不能充当整月。
function taxMonth(value) {
  const text=norm(value);
  const single=/^(\d{4})[-/.年](\d{1,2})月?$/u.exec(text);
  const span=/^自?(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:起)?(?:至|到|~|—|-)(?:(\d{4})[-/.年])?(?:(\d{1,2})[-/.月])?(\d{1,2})日?(?:止)?$/u.exec(text);
  const match=single ?? span;
  if (!match) return '';
  const year=Number(match[1]), m=Number(match[2]);
  if (m<1 || m>12) return '';
  if (span && (Number(span[3])!==1 || Number(span[4] ?? year)!==year || Number(span[5] ?? m)!==m ||
      Number(span[6])!==new Date(Date.UTC(year,m,0)).getUTCDate())) return '';
  return match[1]+'-'+String(m).padStart(2,'0');
}

function scopeField(label) {
  if (scopeFields.includes(label)) return label;
  const name=label.replace(/\((?:公章|盖章|签章|加盖公章)\)$/u,'');
  if (headerNames.has(name)) return headerNames.get(name);
  if (/^(?:本期)?(?:税款|税收)?所属(?:时间|期间|月份|年月|期)$/u.test(name)) return 'period';
  if (/^(?:本表)?纳税人(?:单位)?(?:名称|全称)?$/u.test(name)) return 'taxpayerName';
  if (/^纳税人识别号\(统一社会信用代码\)$/u.test(name)) return 'taxpayerId';
  if (/^(?:上期|上月|上年|上次|前期|历史|比较|原申报|更正前).*(?:所属期|期间|时间|年月|月份)$/u.test(name) ||
      /(?:申报|填表|填报|打印|受理|缴款|入库|办理).*(?:日期|时间|期间|月份|年月|期)$/u.test(name)) return 'otherPeriod';
  if (/(?:受托|代理|代办|涉税专业服务|购买方|销售方|对方|供应商|客户|扣缴义务人).*(?:方|人|机构|名称|全称|单位|识别号|税号|代码)$/u.test(name) ||
      /^(?:购买方|销售方|对方|客户|供应商|扣缴义务人|主管税务机关)$/u.test(name)) return 'otherParty';
  const unitName=name.split(/[(:=]/u,1)[0];
  if (unitName==='单位' || /(?:金额|货币|计量|计价|税额|税款).*单位$/u.test(unitName)) return 'moneyUnit';
  if (/(?:币种|币别|币制|币种代码|货币种类|货币代码)$/u.test(unitName)) return 'currency';
  if (/^(?:备注|填表人|经办人|说明|所属行业|法定代表人(?:姓名)?|注册(?:地址|类型)|生产经营地址|电话号码|联系电话)$/u.test(name)) return 'annotation';
}

// 未使用标准抬头的计划也须从原件得到归属。缺少这些角色用语时，只能与另行印明的抬头相互核实。
function supportsScope(field,label) {
  const name=norm(label);
  if (field==='period') return /^(?:本期|税款)?(?:归属|所属)(?:年月|月份|期间|月度)$/u.test(name);
  if (field==='taxpayerName') return /^(?:本表|报表|申报表)?(?:填报|填写)(?:企业|单位)(?:名称|全称)?$/u.test(name);
  return false;
}

function locatedError(code,location) {
  return Object.assign(readPlanError(code),{location});
}
function checkUnit(value,context,location) {
  if (hasUnsupportedMoneyUnit(value,context)) throw locatedError('vat_form_amount_scope_unverified',location);
}
export function returnMinor(value) {
  const text=norm(value);
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/u.test(text)) return null;
  const n=parseMoney(text.replaceAll(',',''),{allowEmpty:false,allowNegative:true,maxCents:null});
  return n.ok && !n.subCent ? n.cents.toString() : null;
}

function classify(value) {
  const name=norm(value);
  if (fields.includes(name)) return name;
  const role=scopeField(name);
  if (role) return role;
  const label=name.replace(/\((?:(?:金额|计量)?单位[:=]?)?(?:人民币)?元\)$/u,'')
    .replace(/[()/:·、_\-]/gu,'').replace(/(?:人民币)?元$/u,'');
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
  const {tables,pages}=JSON.parse(run.stdout.toString('utf8'));
  for (const page of pages) {
    const onPage=tables.filter(table=>table.page===page.page);
    const printed=[...page.metadata,...onPage.flatMap(table=>table.rows)].map(r=>r.cells.map(norm).join('')).join('\n');
    page.generalForm=printed.includes('增值税') && printed.includes('一般纳税人适用') && !printed.includes('小规模纳税人适用');
    page.unreadable ||= page.generalForm && !onPage.length;
    for (const table of onPage) table.generalForm=page.generalForm;
    if (onPage.length) onPage[0].metadata=page.metadata;
  }
  if (pages.some(page=>page.unreadable) && (inspect || readPlan!==undefined || isNamedReturn(source.name) || pages.some(p=>p.generalForm)))
    throw readPlanError('vat_form_page_unverified');
  return {sha256,tables,pages};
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
      let end=upper.mergedColumnEnds?.[column] ?? column;
      if (['generalGroup','refundGroup'].includes(classify(label))) {
        // CSV 没有合并坐标，只将连续、明确印为本月或累计的子栏归在前一组下。
        if (!table.page) while (end+1<cells.length && !norm(upper.cells[end+1]) &&
            ['currentColumn','yearColumn'].includes(classify(cells[end+1]))) end++;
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
    if (table.page && !table.generalForm) continue;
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

function scopeValue(field,raw,location) {
  const value=field==='period' ? taxMonth(raw) : norm(raw);
  if (!value || (field==='taxpayerId' && !/^[a-z0-9]+$/iu.test(value)))
    throw locatedError('vat_form_scope_unverified',location);
  return value;
}

// 抬头可以分成两格，也可在页眉或页脚的同一行印出多组“字段：值”。
function metadataParts(row) {
  const printed=[];
  for (const [col,cell] of row.cells.entries()) {
    const segments=String(cell ?? '').normalize('NFKC').trim().split(/[\s,;|]+(?=[\p{L}()]{2,32}\s*[:=])/u);
    for (const segment of segments) {
      const text=norm(segment), first=text.search(/[:=]/u);
      if (!text) continue;
      let start=0;
      // 部分 PDF 把并排抬头连成一串。只拆第一个分隔符之后出现的完整抬头。
      if (first>=0) for (const match of text.matchAll(/(?:(?:受托|代理|代办|扣缴义务人)[\p{L}]{0,18}?(?:名称|识别号|代码)|纳税人(?:名称(?:\(公章\))?|识别号(?:\(统一社会信用代码\))?)|(?:税款|税收)所属(?:时间|期间|期)|申报(?:时间|日期|月份)|所属行业|法定代表人(?:姓名)?|注册(?:地址|类型)|生产经营地址|电话号码|联系电话|填表日期|受理日期|(?:金额|计量)?单位|币种)(?=[:=])/gu)) {
        if (match.index<=first) continue;
        printed.push({text:text.slice(start,match.index),column:col+1});
        start=match.index;
      }
      printed.push({text:text.slice(start),column:col+1});
    }
  }
  return printed;
}

function splitDeclaration(text) {
  const explicit=/^([^:=]+)[:=](.*)$/u.exec(text);
  if (explicit) return [explicit[1],explicit[2]];
  const joined=/^(.+?)为(.+)$/u.exec(text) ?? /^((?:税款|税收)?所属(?:时间|期间|月份|期))(自?\d{4}.*)$/u.exec(text);
  return joined && scopeField(joined[1]) ? [joined[1],joined[2]] : [text,undefined];
}

function neighboringLines(first,next) {
  if (!first?.bbox || !next?.bbox) return true;
  const [x,top,,bottom]=first.bbox, [nextX,nextTop,,nextBottom]=next.bbox;
  const height=Math.max(1,bottom-top,nextBottom-nextTop);
  return nextTop-bottom<height*1.8 && Math.abs(nextX-x)<height*8;
}

function readScopeMetadata(rows,scope,{planned=false,margin=false}={}) {
  const parts=rows.map(metadataParts);
  for (let index=0; index<rows.length; index++) {
    let printed=parts[index];
    // 抬头独立成表时，一行并列的是字段，下一行同列才是原值。
    if (!margin && printed.length>1 && parts[index+1]?.length &&
        printed.every(p=>{const [label,value]=splitDeclaration(p.text);return value===undefined && scopeField(label);}) &&
        printed.some(p=>scopeFields.includes(scopeField(p.text)))) {
      const values=rows[++index].cells;
      printed=printed.map(p=>({...p,text:p.text+':'+norm(values[p.column-1])}));
    }
    for (let pos=0; pos<printed.length; pos++) {
      const {text,column}=printed[pos], location={...rows[index].location,column};
      const [label,inline]=splitDeclaration(text);
      const field=scopeField(label);
      if (field==='otherParty' || field==='otherPeriod' || field==='annotation') {
        if (inline===undefined && printed[pos+1] && !scopeField(printed[pos+1].text.split(/[:=]/u,1)[0])) pos++;
        continue;
      }
      checkUnit(text,'text',location);
      if (!scopeFields.includes(field) && field!=='moneyUnit' && field!=='currency') {
        if (/^(?:本表)?(?:纳税人(?:单位)?(?:名称|识别号|全称)|(?:税款|税收)(?:归属|所属))/u.test(label))
          throw locatedError('vat_form_scope_unverified',location);
        if (planned && (printed.length>1 || !/\p{L}/u.test(text))) throw locatedError('source_read_plan_skipped_data',location);
        continue;
      }
      let value=inline;
      if (!value && printed[pos+1]) value=printed[++pos].text;
      if (!value && parts[index+1]?.length===1 && neighboringLines(rows[index].location,rows[index+1].location) &&
          !scopeField(splitDeclaration(parts[index+1][0].text)[0])) value=parts[++index][0].text;
      // PDF 名称可换行。按表外原文顺序保留实际的续行，遇到下一抬头或表名即止。
      if (margin && field==='taxpayerName' && pos===printed.length-1) {
        while (parts[index+1]?.length===1 && neighboringLines(rows[index].location,rows[index+1].location)) {
          const next=parts[index+1][0].text;
          if (!/^[\p{L}\d()·.-]+$/u.test(next) || /项目|栏次|行次|累计|申报表/u.test(next) || scopeField(next)) break;
          value=(value ?? '')+next;
          index++;
        }
      }
      if (field==='moneyUnit' || field==='currency') {
        if (!value) throw locatedError('vat_form_amount_scope_unverified',location);
        checkUnit(value,field==='currency'?'currency':'unit',location);
        scope[field]=true;
      } else {
        value=scopeValue(field,value,location);
        if (scope[field] && value!==scope[field]) throw locatedError('vat_form_scope_unverified',location);
        scope[field]=value;
      }
    }
  }
}

function readRows(tables,readPlan,pages=[]) {
  const candidates=possibleHeaders(tables);
  if (!candidates.length && !readPlan) {
    if (tables.some(t=>t.generalForm || (t.rows.some(hasReturnData) && t.rows.some(r=>r.cells.some(c=>amounts.includes(classify(c)))))))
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
  if ((table.page && !table.generalForm) ||
      table.rows.slice(0,index).some(r=>r.cells.some(c=>norm(c).includes('小规模纳税人适用'))))
    throw readPlanError('vat_form_scope_unverified');
  const scope={};
  for (const page of pages) readScopeMetadata(page.metadata,scope,{margin:true});
  for (const other of tables) if (other!==table) readScopeMetadata(other.rows,scope);
  readScopeMetadata(table.rows.slice(0,grouped?index-1:index),scope,{planned:Boolean(readPlan)});
  const dataRows=table.rows.slice(index+1);
  const known=cells.map(classify);
  const columns=readPlan?.columns ?? Object.fromEntries(known.flatMap((field,i)=>fields.includes(field)?[[field,i+1]]:[]));
  // 表尾声明也管辖其上方的申报数字。先收齐原件所有抬头、落款及单位，再取任一笔。
  if (columns.line) readScopeMetadata(dataRows.filter(r=>!sourceNumber(r.cells[columns.line-1]) && !hasReturnData(r)),scope);
  const required=['line','item','generalCurrent'];
  for (const field of ['taxpayerName','period']) if (!scope[field]) required.push(field);
  try {
    readPlanColumns({columns},cells,{fields,required,classify});
  } catch (error) {
    const field=known.findIndex((meaning,i)=>fields.includes(meaning) && columns[meaning]!==i+1);
    const mapped=Object.entries(columns).find(([meaning,col])=>known[col-1] && known[col-1]!==meaning);
    error.location={...row.location,column:mapped?.[1] ?? (field>=0 ? field+1 : undefined)};
    throw error;
  }
  for (const field of scopeFields) {
    const col=columns[field];
    if (col && known[col-1]!==field && !scope[field] && !supportsScope(field,cells[col-1]))
      throw locatedError('source_read_plan_field_unproved',{...row.location,column:col});
  }
  for (const field of amounts) {
    if (columns[field] && known[columns[field]-1]!==field) throw readPlanError('vat_form_amount_scope_unverified');
  }
  if (known.some(field=>['ambiguousAmount','generalGroup','refundGroup','currentColumn','yearColumn'].includes(field)))
    throw readPlanError('vat_form_amount_scope_unverified');
  const itemColumn=columns.item-1, itemEnd=ends[itemColumn] ?? itemColumn;
  const used=new Set(Object.values(columns).map(column=>column-1));
  for (let col=itemColumn; col<=itemEnd; col++) used.add(col);
  const unitColumns=known.flatMap((field,i)=>field==='moneyUnit' || field==='currency'? [{i,field,context:field==='currency'?'currency':'unit',through:-1}]:[]);
  for (const [i,label] of cells.entries()) {
    const monetary=amounts.includes(known[i]) || known[i]==='moneyUnit' || known[i]==='currency';
    checkUnit(label,monetary?'money':'text',{...row.location,column:i+1});
  }
  const rows=[];
  for (const [offset,data] of dataRows.entries()) {
    const raw=data.cells, line=sourceNumber(raw[columns.line-1]);
    const item=raw.slice(itemColumn,itemEnd+1).map(norm).join('');
    if (!line) {
      if (hasReturnData(data) || (applicableTitles(item).length && norm(raw[columns.generalCurrent-1])))
        throw locatedError('vat_form_field_unverified',data.location);
      continue;
    }
    for (const unit of unitColumns) {
      const location={...data.location,column:unit.i+1};
      const value=raw[unit.i];
      if (norm(value)) {
        checkUnit(value,unit.context,location);
        unit.through=data.mergedRowEnds?.[unit.i] ?? -1;
      } else if (!scope[unit.field] && unit.through<index+1+offset) {
        throw locatedError('vat_form_amount_scope_unverified',location);
      }
    }
    for (const [i,value] of raw.entries()) {
      if (known[i]==='otherParty' || known[i]==='otherPeriod') continue;
      const bareUnit=!known[i] && !used.has(i) && /^[\p{L}\p{Sc}%‰]{1,8}$/u.test(norm(value));
      checkUnit(value,amounts.includes(known[i]) || bareUnit?'money':'text',{...data.location,column:i+1});
    }
    const target=returnLines.some(def=>def[0]===line);
    if (target && raw.some((value,i)=>!used.has(i) && returnMinor(value)!==null))
      throw readPlanError('vat_form_amount_scope_unverified');
    if (readPlan && target && raw.some((value,i)=>!used.has(i) && !known[i] &&
        (taxMonth(value) || (columns.taxpayerName && !known[columns.taxpayerName-1] && /\p{L}/u.test(norm(value))))))
      throw readPlanError('source_read_plan_field_unproved');
    const result={line,item,columns,location:{...data.location,column:columns.generalCurrent}};
    for (const field of scopeFields) {
      const col=columns[field], location={...data.location,column:col};
      const value=col ? scopeValue(field,raw[col-1],location) : scope[field];
      if (scope[field] && value!==scope[field]) throw locatedError('vat_form_scope_unverified',location);
      result[field]=value ?? '';
    }
    for (const field of amounts) if (columns[field]) {
      if (columns[field]>raw.length) throw readPlanError('vat_form_field_unverified');
      result[field]=raw[columns[field]-1];
    }
    result.taxIdPrinted=Boolean(columns.taxpayerId || scope.taxpayerId);
    rows.push(result);
  }
  // 合并导出的多份申报须各自成表，不能丢下异主体或异期间的零散栏次后签出其余数字。
  const groups=groupReturns(rows);
  if (groups.length>1 && groups.some(group=>returnValues(group).findings.some(f=>f.code==='vat_form_field_unverified')))
    throw readPlanError('vat_form_scope_unverified');
  return rows;
}

function groupReturns(rows) {
  const byScope=new Map();
  for (const row of rows) {
    const key=JSON.stringify([row.taxpayerName,row.period,row.taxpayerId]);
    if (!byScope.has(key)) byScope.set(key,[]);
    byScope.get(key).push(row);
  }
  return [...byScope.values()];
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
  const {tables,pages}=sourceLayout(source,timeLeft,readPlan);
  return readRows(tables,readPlan,pages);
}

export function inspectReturnSource(source,{offset,limit,readPlan}={}) {
  const {tables,pages,sha256}=sourceLayout(source,20000,readPlan,true);
  if (readPlan!==undefined) {
    const groups=groupReturns(readRows(tables,readPlan,pages));
    if (!groups.length || groups.some(group=>returnValues(group).findings.some(f=>f.code==='vat_form_field_unverified')))
      throw readPlanError('vat_form_field_unverified');
  }
  return {...describeReadLayout(tables,{kind:'vat',sha256,classify,offset,limit}),...(readPlan!==undefined&&{planValidated:true})};
}
