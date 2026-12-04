// Agent 定位申报表的字段和单位依据。所属期、主体、金额及换算尺度均从同一原件读取。
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readCsvRecords} from './bank-import.mjs';
import {parseMoney} from './money.mjs';
import {describeReadLayout,hasUnsupportedMoneyUnit,readPlanColumns,readPlanError,readPlanRow,sourceReadDigest,validateReadPlan} from './source-read-plan.mjs';
import {amountFields as amounts,amountHeading,amountRole,amountScopeError,exactReturnMinor,isBareReturnUnit,isReturnNumber,
  normalizeReturnText as norm,readMoneyStatement,returnMoneyEvidence,unitColumnScope} from './return-money-units.mjs';

export const returnLines = [
  ['24', '本期应纳', 'currentMinor', /^(?:(?:本期)?应纳税额合计|本期应纳(?:税额)?)$/u],
  ['25', '期初未缴', 'openingMinor', /^期初未缴(?:税额)?$/u],
  ['26', '出口退税', null, /^(?:实收出口(?:开具专用缴款书)?退税额|出口退税(?:额)?)$/u],
  ['27', '本期已缴', 'paidMinor', /^本期已缴(?:税额)?$/u],
  ['32', '期末未缴', 'closingMinor', /^期末未缴(?:税额)?$/u],
];
export {norm as normalizeReturnText};
export const isNamedReturn = name => /增值税.*申报|申报.*增值税|申报原表/iu.test(name ?? '');
const fields = ['taxpayerName','period','line','item',...amounts,'taxpayerId'];
const scopeFields = ['taxpayerName','period','taxpayerId'];
function validateReturnReadPlan(plan,sha256) {
  if (!plan || !Object.hasOwn(plan,'moneyUnits')) return validateReadPlan(plan,{kind:'vat',sha256});
  if (Object.getPrototypeOf(plan)!==Object.prototype) throw readPlanError();
  const {moneyUnits,...positions}=plan;
  validateReadPlan(positions,{kind:'vat',sha256});
  if (!Array.isArray(moneyUnits)) throw readPlanError();
  const seen=new Set();
  for (const ref of moneyUnits) {
    if (!ref || Object.getPrototypeOf(ref)!==Object.prototype ||
        Object.keys(ref).some(k=>!['table','area','row','column','appliesTo'].includes(k)) ||
        ![ref.table,ref.row,ref.column].every(n=>Number.isSafeInteger(n) && n>0) ||
        !['body','metadata'].includes(ref.area) ||
        !(ref.appliesTo==='table' || (amounts.includes(ref.appliesTo) && Object.hasOwn(positions.columns,ref.appliesTo))))
      throw readPlanError();
    const key=[ref.table,ref.area,ref.row,ref.column,ref.appliesTo].join('/');
    if (seen.has(key)) throw readPlanError();
    seen.add(key);
  }
}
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
const ordinaryAmount=/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/u;
export function returnMinor(value) {
  const text=norm(value);
  if (!ordinaryAmount.test(text)) return null;
  const n=parseMoney(text.replaceAll(',',''),{allowEmpty:false,allowNegative:true,maxCents:null});
  return n.ok && !n.subCent ? n.cents.toString() : null;
}

function classify(value) {
  const name=norm(value);
  if (fields.includes(name)) return name;
  const role=scopeField(name);
  if (role) return role;
  return amountRole(name);
}

function sourceLayout(source,timeLeft,readPlan,inspect=false) {
  const sha256=sourceReadDigest(source.bytes);
  if (source.sha256 !== undefined && source.sha256 !== sha256) throw readPlanError('source_read_plan_source_changed');
  if (readPlan !== undefined) validateReturnReadPlan(readPlan,sha256);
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
  // 无表页的封面或落款也要能按布局回执引用。追加其表外位置，保留所有原有表号。
  const unboundPages=pages.filter(page=>page.metadata.length && !tables.some(t=>t.page===page.page));
  for (const {page,metadata} of unboundPages) tables.push({page,rows:[],metadata});
  return {sha256,tables};
}

// 分组表头使用原 PDF 矩形的跨度。每个“本月数”/“本年累计”只继承实际覆盖它的父格。
function headerAt(table,index) {
  const row=table.rows[index], upper=table.rows[index-1];
  const cells=[...row.cells], ends={...row.mergedColumnEnds}, parents=[];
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
        for (let j=column; j<=end; j++) if (norm(cells[j])) {
          parents[j]=column;
          cells[j]=amountHeading(label).label+'/'+amountHeading(cells[j]).label;
        }
      } else if (!norm(cells[column])) {
        cells[column]=label;
        ends[column]=end;
      }
    }
  }
  return {cells,ends,grouped,parents};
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

function splitDeclaration(text) {
  const explicit=/^([^:=]+)[:=](.*)$/u.exec(text);
  if (explicit) return [explicit[1],explicit[2]];
  const joined=/^(.+?)为(.+)$/u.exec(text) ?? /^((?:税款|税收)?所属(?:时间|期间|月份|期))(自?\d{4}.*)$/u.exec(text);
  return joined && scopeField(joined[1]) ? [joined[1],joined[2]] : [text,undefined];
}

const noteLabel=/^(?:本(?:申报|报)?表)?(?:备注|说明|附注)$/u;
function scalarMetadata(label) {
  const field=scopeField(label);
  return !noteLabel.test(label) && (scopeFields.includes(field) || ['otherParty','otherPeriod','annotation'].includes(field));
}

// 只有指向某一期间、对象、栏次或附带条件的抬头才能限定邻格。普通标题和分隔线不产生作用域。
const otherPeriod=/(?:上|前|下|往)(?:一|个)?(?:年度?|季度?|月|期)|去年|明年|历史|原申报|更正前/u;
const otherParty=/受托|代理|代办|对方|他方|第三方|供应商|客户|[购销](?:买|售)?方|扣缴义务人|(?:其他|其它|其余|另一|别的)(?:纳税人|申报人|企业|主体|单位)|外(?:部单位|单位|企业)/u;
const otherForm=/示例|样例|样表|范例|举例|例如|演示|附表|(?:另(?:一[份张个]?)?|其他)(?:报|申报)?表/u;
const externalCaption=text=>otherPeriod.test(text) || otherParty.test(text) || otherForm.test(text);
const conditional=/方可|方能|才(?:能|可|生效)|(?:需|须|尚待|有待).*(?:审批|核准|确认|同意|签章)|(?:批准|审批|核准|签章)后(?:适用|生效)/u;
const qualification=/仅|只(?:限|供|适用)|不(?:适用|采用|计入|包含|含|属)|除外|以外|例外|假设|如果|若|专用|适用范围|限定|部分|专栏/u;
const unsettled=/可能|或许|暂定|待(?:核|定|确|明)|未(?:定|知|核|明|确认|确定)|不确定|不一定|另行(?:核|定|确)|(?:需|须|有待)确认|以.+为准/u;
const basis=/金额|税额|币种|币别|尺度|口径|计量|度量|换算|单位(?!名称|全称|代码|地址|电话|联系人|负责人)/u;
const backReference=/上述|前述|以上|上例|上(?:文|面|述)的?|所述|该(?:项|单位|声明|口径)|此(?:项|例|单位|声明|口径)/u;
const currentUnsettled=/(?:本期|当期|当前|目前|本表)[^;,。]*(?:可能|待|未|另行|须|需|不确定)/u;
const tableSubject=/(?:[本全整该此](?:申报|报)?表|主表|表中|表内|[上下]列(?:金额|数字|数值|数据)|增值税(?:及附加税费|纳税)?申报(?:主)?表)/u;
const separator=/^[\p{Pd}_=*·.…─━]{2,}$/u;
const documentTitle=/^(?:标题|(?:文件|报表|表单|表格|文档|表)(?:名(?:称)?|标题))$/u;
const formTitle=/增值税(?:及附加税费|纳税)?申报(?:主|原)?表/u;
const printedMonth=/\d{4}[-/.年]\d{1,2}月?/gu;
const namedOrganization=/公司|企业|事务所|合作社|营业部|分支机构/u;
const currentPeriod=/本期|当期|当前|本月/u;
const neutralCaption=/^(?:本期|当期|当前|本月|本次|合成|验收用|报送|申报|月度|业务|工作|原始|本表|补充|填写|填表|编表|制表|编制|资料来源|异形)*(?:资料(?:汇总|[甲乙丙丁])?|材料汇编|底表|月报|说明|附注|须知)$/u;
// 单纯的他方／他期抬头可以被重新印明的同一项身份替代。复句中不明的附加要求必须保留。
function additionalRestriction(title) {
  if (conditional.test(title) || qualification.test(title) || unsettled.test(title)) return true;
  return title.split(/[,;。!？]/u).slice(1).some(clause=>clause && !neutralCaption.test(clause));
}
function printedTitleOwner(title,{name,period}) {
  let words=title;
  if (name) words=words.replaceAll(name,'');
  let otherMonth=false;
  words=words.replace(printedMonth,date=>{
    if (!period || taxMonth(date)!==period) otherMonth=true;
    return '';
  });
  if (otherMonth) return 'external';
  words=words.replace(/[()《》]/gu,'');
  if (formTitle.test(words)) {
    const rest=words.replace(formTitle,'');
    if (/^(?:本期|当期|当前|本月|本次|合成|验收用|一般纳税人适用|填表说明|附注)*$/u.test(rest)) return;
  } else {
    if (!words || neutralCaption.test(words)) return;
  }
  if (externalCaption(words) || namedOrganization.test(words)) return 'external';
  // 汇总题签可以省略企业全称的后缀，但所印简称须逐字对应本表唯一主体。未知分区不能授权邻格。
  const collection=/^(.{2,})(?:资料汇总|材料汇编)$/u.exec(words);
  if (collection && name?.startsWith(collection[1])) return;
  return 'unverified';
}
function unresolvedBasis(text) {
  return basis.test(text) && unsettled.test(text) && (!externalCaption(text) || currentUnsettled.test(text));
}
function qualifiesPrevious(part) {
  if (!part) return false;
  const text=noteLabel.test(part.label) ? part.inline ?? '' : part.text;
  const separate=[otherPeriod,otherParty,otherForm].some(kind=>kind.exec(text)?.index===0);
  if (separate && !backReference.test(text) && !/本期|当期|本表|本申报表/u.test(text)) return false;
  return unresolvedBasis(text) || conditional.test(text) || (backReference.test(text) && (externalCaption(text) || qualification.test(text))) ||
    /^(?:仅|只)(?:作|供|限|用于|适用于)|^不适用于(?:本表|本期)/u.test(text);
}
function declarationOwner({label,field,inline}) {
  if (field==='otherPeriod' || field==='otherParty' && /(?:名称|全称|识别号|税号|代码)$/u.test(label)) return 'externalField';
  if (field==='otherParty') return /(?:金额|税额|货币|计量|计价)单位$/u.test(label) ? undefined : 'otherParty';
  if (field || noteLabel.test(label)) return;
  const title=documentTitle.test(label) ? inline : inline ? label+':'+inline : label;
  if (!title || separator.test(title)) return;
  // 具名表可能先于纳税人、所属期印出。等取到同一张表的原文后再定归属。
  if (formTitle.test(title) && !basis.test(title)) return {title};
  if (externalCaption(title)) {
    // 另一期间或主体自己已写完的金额声明不接管下一格的新声明。
    if (basis.test(title) && (unsettled.test(title) || /列示|填列|列报|折算为|换算为/u.test(title))) return;
    return {title};
  }
  const role=amountRole(label);
  if (amounts.includes(role)) return role;
  if (role || qualification.test(title) || conditional.test(title) ||
      (unsettled.test(title) && (basis.test(title) || /适用|归属|条件|主体|期间|范围/u.test(title)))) return 'unverified';
  if (neutralCaption.test(title) && !currentPeriod.test(title)) return;
  return {title};
}

// 同格的姓名、税期和独立声明可以分别印出。声明后的条件和主语保留在原句，不从长句中截取“金额单位”。
function metadataParts(row,context) {
  const printed=[];
  for (const [col,cell] of row.cells.entries()) {
    const original=String(cell ?? '').normalize('NFKC').trim();
    if (!original) continue;
    const location={table:context.table,area:context.area,...row.location,column:col+1};
    const throughColumn=(row.mergedColumnEnds?.[col] ?? col)+1;
    const throughRow=row.mergedRowEnds?.[col]!==undefined ? row.mergedRowEnds[col]+1 : row.location.row;
    const add=text=>{
      const [label,inline]=splitDeclaration(text);
      const field=noteLabel.test(label)?'annotation':scopeField(label);
      printed.push({text,label,inline,field,location,throughColumn,throughRow});
    };
    const addSegment=raw=>{
      const text=norm(raw);
      if (!text) return;
      let start=0;
      // 文本 PDF 有时不留并排抬头的间隔；只有上一个已是完整的身份或日期字段，才拆下一个具名抬头。
      for (const match of text.matchAll(/(?:(?:受托|代理|代办|扣缴义务人)[\p{L}]{0,18}?(?:名称|识别号|代码)|纳税人(?:名称(?:\(公章\))?|识别号(?:\(统一社会信用代码\))?)|(?:税款|税收)所属(?:时间|期间|期)|申报(?:时间|日期|月份)|所属行业|法定代表人(?:姓名)?|注册(?:地址|类型)|生产经营地址|电话号码|联系电话|填表日期|受理日期)(?=[:=])/gu)) {
        const prefix=text.slice(start,match.index);
        const [label,value]=splitDeclaration(prefix);
        if (!value || !scalarMetadata(label)) continue;
        add(prefix);
        start=match.index;
      }
      add(text.slice(start));
    };
    let start=0;
    for (const boundary of original.matchAll(/[;。|\r\n]+|[\s,]+(?=[\p{L}()]{2,32}\s*[:=])/gu)) {
      const left=original.slice(start,boundary.index), text=norm(left);
      const [label,inline]=splitDeclaration(text);
      // 同一物理格可以先印标题再换行印一条声明；金额句开始后仍整句校验其例外和附带条件。
      if (!scalarMetadata(label) && !documentTitle.test(label) && (inline!==undefined || !text || isBareReturnUnit(text) ||
          readMoneyStatement(text,location,context,{measure() {}}))) continue;
      addSegment(left);
      start=boundary.index+boundary[0].length;
    }
    addSegment(original.slice(start));
  }
  for (let i=1;i<printed.length;i++) {
    const previous=printed[i-1],next=printed[i];
    if ((next.location.column===previous.location.column || next.location.column===previous.throughColumn+1) &&
        next.throughRow===previous.throughRow) previous.right=next;
  }
  return printed;
}

function neighboringLines(first,next,throughRow) {
  if (!next || first.page!==next.page) return false;
  if (first.row!==undefined) return next.row===(throughRow ?? first.row)+1;
  if (next.line!==first.line+1 || !first.bbox || !next.bbox) return false;
  const [x,top,,bottom]=first.bbox, [nextX,nextTop,,nextBottom]=next.bbox;
  const height=Math.max(1,bottom-top,nextBottom-nextTop);
  return nextTop>top && nextBottom>bottom && nextTop-bottom<height*1.8 && Math.abs(nextX-x)<=height*2;
}

function readScopeMetadata(rows,scope,context,{planned=false,margin=false}={}) {
  const parts=rows.map(row=>metadataParts(row,context));
  const byRow=new Map(rows.map((r,i)=>[r.location.row ?? r.location.line,i]));
  const consumed=new Set(),captions=new Map();
  // 先辨认候选格的完整声明；等真正读到该格并看齐相邻抬头时，才可登记其单位。
  const probe={measure() {}};
  function independent(part) {
    return readMoneyStatement(part.text,part.location,context,probe);
  }
  function statement(part,text=part.text,valuePart=part) {
    const {location}=valuePart;
    const owners=new Set([...(captions.get(part) ?? []),...(captions.get(valuePart) ?? [])]);
    if (context.local && !scalarMetadata(part.label) && unresolvedBasis(text))
      context.uncertainties.push({owners,location});
    return readMoneyStatement(text,location,context,{measure(value,scope,at,options) {
      context.declarations.push({value,scope,at,options,owners,exception:followingCondition(valuePart),explicit:scope!=='table' || tableSubject.test(text)});
    }});
  }
  function rowBelow(part) {
    const index=byRow.get((part.throughRow ?? part.location.line)+1);
    return index!==undefined && neighboringLines(part.location,rows[index].location,part.throughRow) ? parts[index] : [];
  }
  function below(part) {
    return rowBelow(part).find(p=>p.location.column===part.location.column && p.throughColumn===part.throughColumn);
  }
  function followingCondition(part) {
    const pending=[part.right,below(part)],seen=new Set();
    while (pending.length) {
      const next=pending.pop();
      if (!next || seen.has(next)) continue;
      seen.add(next);
      if (qualifiesPrevious(next)) return true;
      const title=noteLabel.test(next.label) || documentTitle.test(next.label) ? next.inline ?? next.label : next.text;
      if (noteLabel.test(title) || neutralCaption.test(title)) pending.push(next.right,below(next));
    }
    return false;
  }
  function qualifyNeighbors(owner,part) {
    function qualify(neighbor,subject=owner) {
      if (!captions.has(neighbor)) captions.set(neighbor,new Set());
      captions.get(neighbor).add(subject);
    }
    const right=part.right;
    // 两列分别印抬头并各有下格时属于并排区域。同格换行或横向抬头后直接印单位仍保持相邻。
    const parallel=right && right.location.column>part.location.column && below(part) && below(right) &&
      !right.field && !noteLabel.test(right.label) && declarationOwner(right) && !independent(right);
    if (right && !parallel) qualify(right);
    for (const next of rowBelow(part)) if (next.location.column<=part.throughColumn && next.throughColumn>=part.location.column)
      qualify(next,next.location.column>=part.location.column && next.throughColumn<=part.throughColumn ? owner : 'unverified');
    // 纵向合并的分区抬头也覆盖其每一行的右邻格，止于印刷的下边界。
    if (part.throughRow>part.location.row) for (let row=part.location.row;row<=part.throughRow;row++) {
      const next=parts[byRow.get(row)]?.find(p=>p.location.column===part.throughColumn+1);
      if (next) qualify(next,next.throughRow<=part.throughRow ? owner : 'unverified');
    }
  }
  function passHeading(part,owner,text) {
    const caption=documentTitle.test(part.label) && part.inline ? part.inline : text;
    if (!owner && !noteLabel.test(caption) && !neutralCaption.test(caption)) return;
    const heading={owner,parents:[...(captions.get(part) ?? [])]};
    context.headings.push(heading);
    qualifyNeighbors(heading,part);
  }
  for (let index=0; index<rows.length; index++) {
    const printed=parts[index];
    const unclaimed=[],captionColumns=new Set();
    for (const part of printed) {
      const {text,label,inline,field,location}=part;
      if (consumed.has(part)) continue;
      const unit=field==='moneyUnit' || field==='currency';
      const note=noteLabel.test(label);
      const scalar=scalarMetadata(label);
      const neighbors=[part.right,below(part)].filter(Boolean);
      const owner=declarationOwner(part);
      if (!scalar && !unit && !note && statement(part)) continue;
      if (!note || !inline) passHeading(part,owner,label);
      if (!unit && !note && !scalar) {
        if (/^(?:本表)?(?:纳税人(?:单位)?(?:名称|识别号|全称)|(?:税款|税收)(?:归属|所属))/u.test(label))
          throw locatedError('vat_form_scope_unverified',location);
        if (planned && !separator.test(text)) {
          captionColumns.add(location.column);
          if ((!owner || owner.title) && !documentTitle.test(label)) unclaimed.push(part);
        }
        continue;
      }
      let value=inline,valuePart=part;
      if (!value) {
        // 空格是一格。横向到实际合并边的下一格，纵向按原列和跨度找值；填入值的行仍须逐格读取。
        for (const neighbor of neighbors) {
          if (consumed.has(neighbor) || neighbor.field || neighbor.inline!==undefined) continue;
          if (!isBareReturnUnit(neighbor.text) && independent(neighbor)) continue;
          value=neighbor.text;
          valuePart=neighbor;
          consumed.add(neighbor);
          if (owner) passHeading(neighbor,owner,neighbor.text);
          break;
        }
      }
      const valueLocation=valuePart.location;
      if (unit) {
        if (!value) throw amountScopeError(location);
        if (!statement(part,label+':'+value,valuePart) && unitColumnScope(label)!==undefined)
          throw amountScopeError(valueLocation);
        continue;
      }
      if (note) {
        if (value && !statement(part,value,valuePart)) {
          const subject=declarationOwner({label:value});
          passHeading(valuePart,subject,value);
        }
        continue;
      }
      // 保留身份、他方、历史字段的原主语。内嵌的含糊金额声明不能按本表口径登记。
      if (value) statement(part,label+':'+value,valuePart);
      if (!scopeFields.includes(field)) continue;
      // 名称换行只沿页边同一位置续读。其他行和其他字段仍在原位置独立处理。
      if (margin && field==='taxpayerName' && value && printed.at(-1)===part) {
        let next=below(valuePart);
        while (next && parts[byRow.get(next.location.line)].length===1 && !next.field && !consumed.has(next) &&
            /^[\p{L}\d()·.-]+$/u.test(next.text) && !/项目|栏次|行次|累计|申报表/u.test(next.text) && !independent(next)) {
          value+=next.text;
          consumed.add(next);
          next=below(next);
        }
      }
      value=scopeValue(field,value,valueLocation);
      if (scope[field] && value!==scope[field]) throw locatedError('vat_form_scope_unverified',valueLocation);
      scope[field]=value;
    }
    // 表头之前可有一个独立标题。其余未解释的列、数值和键值数据不能随选定表头而跳过。
    for (const part of unclaimed) if (part.inline || !/\p{L}/u.test(part.text) || captionColumns.size>1)
      context.unclaimed.push(part);
  }
}

function resolvePrintedTitles({declarations,unclaimed,headings,uncertainties},rows,money) {
  const first=rows[0]?.row;
  const name=rows.every(({row})=>row.taxpayerName===first.taxpayerName) ? first?.taxpayerName : undefined;
  const period=rows.every(({row})=>row.period===first.period) ? first?.period : undefined;
  const original={name,period};
  for (const part of unclaimed) if (printedTitleOwner(part.text,original)==='unverified')
    throw locatedError('source_read_plan_skipped_data',part.location);
  function inheritedLimits(parents) {
    const limits=new Set();
    for (const parent of parents) {
      if (parent==='unverified') limits.add(parent);
      else for (const limit of parent.limits) limits.add(limit);
    }
    return limits;
  }
  const outside=limits=>limits.has('otherParty') || limits.has('otherPeriod') || limits.has('external');
  // 按原件顺序分别传递主体、期间和使用条件。新标题只重立它实际印明的那一项。
  for (const heading of headings) {
    const limits=inheritedLimits(heading.parents);
    const {owner}=heading;
    heading.limits=limits;
    if (!owner) continue;
    if (!owner.title) {
      if (amounts.includes(owner)) for (const field of amounts) limits.delete(field);
      limits.add(owner);
      continue;
    }
    const {title}=owner, status=printedTitleOwner(title,original);
    const words=name ? title.replaceAll(name,'') : title;
    const months=[...words.matchAll(printedMonth)].map(([raw])=>taxMonth(raw));
    if (status==='external') {
      const party=otherParty.test(words) || namedOrganization.test(words);
      const time=otherPeriod.test(words) || months.some(v=>v!==period);
      if (party) limits.add('otherParty');
      if (time) limits.add('otherPeriod');
      if ((!party && !time) || otherForm.test(words)) limits.add('external');
      if (additionalRestriction(words)) limits.add('unverified');
    } else if (status) limits.add(status);
    else {
      const party=Boolean(name && title.includes(name));
      const time=currentPeriod.test(words) || months.includes(period);
      if (party) limits.delete('otherParty');
      if (time) limits.delete('otherPeriod');
    }
  }
  for (const {owners,location} of uncertainties)
    if (!outside(inheritedLimits(owners))) throw amountScopeError(location);
  for (const {value,scope,at,options,owners,exception,explicit} of declarations) {
    const applicable=inheritedLimits(owners);
    if (outside(applicable)) continue;
    // 已印完值的独立他方姓名/日期不能取得旁边明确写着“本表”的新声明。
    if (explicit) applicable.delete('externalField');
    if (exception || applicable.size>1 || applicable.has('unverified')) throw amountScopeError(at);
    const [owner]=applicable;
    if (owner==='externalField') continue;
    if (owner && explicit && owner!==scope) throw amountScopeError(at);
    money.measure(value,owner ?? scope,at,options);
  }
}

function readRows(tables,readPlan) {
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
  const index=table.rows.indexOf(row), {cells,ends,grouped,parents}=headerAt(table,index);
  if (tables.some(t=>(t===table?t.rows.slice(0,index):t.rows).some(hasReturnData)))
    throw readPlanError('source_read_plan_header_ambiguous');
  if ((table.page && !table.generalForm) ||
      table.rows.slice(0,index).some(r=>r.cells.some(c=>norm(c).includes('小规模纳税人适用'))))
    throw readPlanError('vat_form_scope_unverified');
  const dataRows=table.rows.slice(index+1);
  const known=cells.map(classify);
  const columns=readPlan?.columns ?? Object.fromEntries(known.flatMap((field,i)=>fields.includes(field)?[[field,i+1]]:[]));
  const scope={}, money=returnMoneyEvidence(readPlan?.moneyUnits,amounts.filter(field=>columns[field]));
  const body={table:selection.table,area:'body',local:true,page:table.page,selectedPage:table.page,
    declarations:[],unclaimed:[],headings:[],uncertainties:[]};
  for (const [i,other] of tables.entries()) {
    const context={...body,table:i+1,page:other.page,local:other===table};
    if (other.metadata) readScopeMetadata(other.metadata,scope,{...context,area:'metadata'},{margin:true});
    if (other!==table) readScopeMetadata(other.rows,scope,context);
  }
  readScopeMetadata(table.rows.slice(0,grouped?index-1:index),scope,body,{planned:Boolean(readPlan)});
  // 表尾声明也管辖其上方的申报数字。先收齐原件所有抬头、落款及单位，再取任一笔。
  if (columns.line) readScopeMetadata(dataRows.filter(r=>!sourceNumber(r.cells[columns.line-1]) && !hasReturnData(r)),scope,body);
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
    if (columns[field] && known[columns[field]-1]!==field) throw amountScopeError({...row.location,column:columns[field]});
  }
  const ambiguous=known.findIndex(field=>['ambiguousAmount','generalGroup','refundGroup','currentColumn','yearColumn'].includes(field));
  if (ambiguous>=0) throw amountScopeError({...row.location,column:ambiguous+1});
  const itemColumn=columns.item-1, itemEnd=ends[itemColumn] ?? itemColumn;
  const used=new Set(Object.values(columns).map(column=>column-1));
  for (let col=itemColumn; col<=itemEnd; col++) used.add(col);
  const unitColumns=known.flatMap((field,i)=>field==='moneyUnit' || field==='currency'? [{i,field,scope:unitColumnScope(cells[i]),through:-1}]:[]);
  const at=(r,column)=>({table:selection.table,area:'body',...r.location,column});
  for (const [i,label] of cells.entries()) {
    if (amounts.includes(known[i])) {
      const own=amountHeading(row.cells[i]).annotation;
      if (own!==undefined) money.measure(own,known[i],at(row,i+1));
      if (parents[i]!==undefined) {
        const parent=table.rows[index-1], col=parents[i], printed=amountHeading(parent.cells[col]).annotation;
        if (printed!==undefined) money.measure(printed,known[i],at(parent,col+1));
      }
    } else checkUnit(label,known[i]==='moneyUnit' || known[i]==='currency'?'money':'text',at(row,i+1));
  }
  const rowsWithUnits=[];
  for (const [offset,data] of dataRows.entries()) {
    const raw=data.cells, line=sourceNumber(raw[columns.line-1]);
    const item=raw.slice(itemColumn,itemEnd+1).map(norm).join('');
    if (!line) {
      if (hasReturnData(data) || (applicableTitles(item).length && norm(raw[columns.generalCurrent-1])))
        throw locatedError('vat_form_field_unverified',data.location);
      continue;
    }
    const rowUnits=[];
    for (const unit of unitColumns) {
      const location=at(data,unit.i+1);
      const value=raw[unit.i];
      if (norm(value)) {
        unit.proof=money.measure(value,unit.scope,location,{rowOnly:true,currencyOnly:unit.field==='currency',requireValue:true});
        unit.through=data.mergedRowEnds?.[unit.i] ?? -1;
      } else if (unit.through<index+1+offset) {
        unit.proof=undefined;
        if (unit.field==='currency') money.requireCurrency(unit.scope,location);
      }
      if (unit.proof) rowUnits.push(unit.proof);
    }
    for (const [i,value] of raw.entries()) {
      if (['otherParty','otherPeriod','moneyUnit','currency'].includes(known[i])) continue;
      if (known[i]==='annotation') {
        if (/^(?:备注|说明|附注)$/u.test(norm(cells[i]))) readMoneyStatement(value,at(data,i+1),body,money);
        continue;
      }
      const bareUnit=!known[i] && !used.has(i) && /^[\p{L}\p{Sc}%‰]{1,8}$/u.test(norm(value));
      checkUnit(value,amounts.includes(known[i]) || bareUnit?'money':'text',at(data,i+1));
    }
    const target=returnLines.some(def=>def[0]===line);
    const extra=target ? raw.findIndex((value,i)=>!used.has(i) && isReturnNumber(value)) : -1;
    if (extra>=0) throw amountScopeError(at(data,extra+1));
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
    rowsWithUnits.push({row:result,rowUnits});
  }
  resolvePrintedTitles(body,rowsWithUnits,money);
  const unitsForRow=money.finish();
  const rows=rowsWithUnits.map(({row,rowUnits})=>({...row,unitDigits:unitsForRow(rowUnits)}));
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
  const missing=new Set();
  // 累计数只核栏位与原数格式，不参加本期账表对账。已印明的精度仍按原单位检查。
  function validPrintedAmount(row,field) {
    const digits=row.unitDigits?.[field];
    return digits===undefined ? ordinaryAmount.test(norm(row[field])) : exactReturnMinor(row[field],digits)!==null;
  }
  function comparedMinor(row,field) {
    const digits=row.unitDigits?.[field];
    if (digits!==undefined) return exactReturnMinor(row[field],digits);
    if (!isReturnNumber(row[field])) return null;
    if (!missing.has(field)) {
      missing.add(field);
      const column=row.columns[field], name=field==='generalCurrent'?'一般项目本月数':'即征即退项目本月数';
      findings.push({code:'vat_form_amount_unit_missing',number:row.line,field,location:{...row.location,column},
        note:'请补第'+column+'列（'+name+'）的单位依据，标出原件中适用于该列的位置。'});
    }
    return undefined;
  }
  for (const [number] of returnLines) {
    const matches=rows.filter(row=>row.line===number), row=matches[0];
    const titles=row ? applicableTitles(row.item) : [];
    let amount,field;
    if (matches.length!==1) field='line';
    else if (titles.length!==1 || titles[0][0]!==number) field='item';
    else {
      amount=comparedMinor(row,'generalCurrent');
      if (amount===null) field='generalCurrent';
      else field=['generalYtd','refundYtd'].find(key=>!emptyAmount(row[key]) && !validPrintedAmount(row,key));
    }
    if (field) findings.push({code:'vat_form_field_unverified',number,location:row&&{...row.location,column:row.columns[field]}});
    else if (amount!==undefined) values[number]=amount;
  }
  for (const row of rows) {
    if (!returnLines.some(line=>line[0]===row.line)) {
      const field=['generalCurrent','generalYtd','refundYtd'].find(key=>!emptyAmount(row[key]) && !validPrintedAmount(row,key));
      if (field) findings.push({code:'vat_form_field_unverified',number:row.line,location:{...row.location,column:row.columns[field]}});
    }
    if (!emptyAmount(row.refundCurrent)) {
      const refund=comparedMinor(row,'refundCurrent');
      if (refund!==undefined && refund!=='0') findings.push({code:refund===null?'vat_form_field_unverified':'vat_other_tax_scope_requires_review',
        number:row.line,location:{...row.location,column:row.columns.refundCurrent}});
    }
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
    const groups=groupReturns(readRows(tables,readPlan));
    if (!groups.length) throw readPlanError('vat_form_field_unverified');
    for (const group of groups) {
      const {findings}=returnValues(group);
      const invalid=findings.find(f=>f.code==='vat_form_field_unverified') ?? findings.find(f=>f.code==='vat_form_amount_unit_missing');
      if (invalid) throw Object.assign(locatedError(invalid.code,invalid.location),{field:invalid.field,hint:invalid.note});
    }
  }
  return {...describeReadLayout(tables,{kind:'vat',sha256,classify,offset,limit}),...(readPlan!==undefined&&{planValidated:true})};
}
