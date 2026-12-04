// 增值税原表的币种、金额单位和列示精度各有含义。计划只引用已印位置，换算因子由本机确定。
import {hasUnsupportedMoneyUnit,readPlanError} from './source-read-plan.mjs';

export const amountFields=['generalCurrent','generalYtd','refundCurrent','refundYtd'];
export const normalizeReturnText=value=>String(value ?? '').normalize('NFKC').replace(/\s/gu,'');
const norm=normalizeReturnText;
const yuanDigits=2;
const decimal=/^([+-]?)(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d+))?$/u;
export const isReturnNumber=value=>decimal.test(norm(value));

// 单位对应一单位原数的分位数。只移动十进制小数点；被移出分位的任何非零数字均待核。
export function exactReturnMinor(value,digits) {
  const parsed=decimal.exec(norm(value));
  if (!parsed) return null;
  const [,sign,whole,fraction='']=parsed;
  if (/[1-9]/u.test(fraction.slice(digits))) return null;
  return BigInt(sign+whole.replaceAll(',','')+fraction.slice(0,digits).padEnd(digits,'0')).toString();
}

export function amountScopeError(location) {
  return Object.assign(readPlanError('vat_form_amount_scope_unverified'),{location});
}

// 把附在金额表头上的括注与字段本身分开；后续须另验括注，不能删去未知限定后直接取数。
export function amountHeading(value) {
  const text=norm(value);
  const note=/^([^()]+)\((.+)\)$/u.exec(text) ?? /^(.+?)[/:]((?:人民币|CNY|RMB)?(?:万元|元|分))$/iu.exec(text)
    ?? /^(.+?)((?:人民币)?(?:万元|元))$/u.exec(text);
  return note ? {label:note[1],annotation:note[2]} : {label:text};
}

export function amountRole(value) {
  const label=amountHeading(value).label.replace(/[()/:·、_\-]/gu,'');
  if (amountFields.includes(label)) return label;
  const group=/一般计税项目|一般项目|普通项目|一般计税|即征即退(?:项目)?/u.exec(label)?.[0];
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

const precision=/(?:列至|计至|精确(?:到|至)|保留(?:到|至))(?:角分|分)/gu;
const currency=/^(?:人民币|人民幣|CNY|RMB|¥)$/iu;
const unitLabel=/(?:金额|货币|计价|计量|税额|税款)*(?:单位|币种(?:代码)?|币别|币制|货币(?:代码|种类))$/u;
const currencyLabel=/(?:币种(?:代码)?|币别|币制|货币(?:代码|种类))$/u;
const moneyNote=/^(?:备注|说明|附注)[:=]/u;
const printedForm=/^(?:(?:本文件|本册|本份)?(?:第[一二三四五六七八九十百零〇两\d]+页|[下次上前]页)?的?)《?增值税(?:及附加税费|纳税)?申报(?:主)?表》?/u;

// 币种“人民币”可与“万元”并列；单独的币种和“列至角分”都没有给出金额所用的倍率。
function denomination(value,location,{currencyOnly=false,requireValue=false}={}) {
  let text=norm(value).replace(/[。;]+$/u,'');
  if (!text) throw amountScopeError(location);
  text=text.replace(precision,'').replace(/\(\)/gu,'').replace(/[,、]+(?=\)|$)/gu,'')
    .replace(/^(?:(?:金额|货币|计量|计价)?单位(?:为|[:=])?)/u,'');
  if (!text) {
    if (currencyOnly || requireValue) throw amountScopeError(location);
    return null;
  }
  if (currency.test(text)) return null;
  const match=/^(?:人民币|人民幣|CNY|RMB|¥)?(万元|萬圓|元|圆|圓|分)$/iu.exec(text)
    ?? /^(?:人民币|人民幣|CNY|RMB|¥)\((万元|萬圓|元|圆|圓|分)\)$/iu.exec(text)
    ?? /^(万元|萬圓|元|圆|圓|分)\((?:人民币|人民幣|CNY|RMB)\)$/iu.exec(text);
  if (!match) throw amountScopeError(location);
  const unit=match[1];
  if (currencyOnly) {
    if (/万|萬|分/u.test(unit)) throw amountScopeError(location);
    return null;
  }
  return unit==='分' ? 0 : /^[万萬]/u.test(unit) ? 6 : yuanDigits;
}

// 只将整表或能从原文复原的金额栏当作声明的主语。“一般项目”本身并不等于“一般项目本月数”。
function declaredScope(subject) {
  const text=subject.replace(printedForm,'')
    .replace(/^(?:(?:本|全|整|该|此)(?:申报|报)?表(?:格)?|表中|表内|主表|[上下]列(?=金额|数字|数值|数据))/u,'')
    .replace(/(?:所列|全部|所有|各(?:栏|项)?|的|金额|税额|税款|数字|数值|数据|采用|使用|统一|计量|度量|单位|口径|尺度)+$/u,'');
  if (!text) return 'table';
  const role=amountRole(text);
  if (amountFields.includes(role)) return role;
}

export function unitColumnScope(label) {
  return declaredScope(norm(label).split(/[(:=]/u,1)[0].replace(unitLabel,''));
}

// 旁页的“本表”只能证明旁页自身。跨页至少须指名这份申报表；注明目标页时还要与实际页号一致。
function belongsToReturn(subject,{local,page,selectedPage}) {
  if (local && !/第[一二三四五六七八九十百零〇两\d]+页|(?:下|次|上|前)页/u.test(subject)) return true;
  if (!printedForm.test(subject) || !selectedPage) return false;
  const ordinal=/第([一二三四五六七八九十百零〇两\d]+)页/u.exec(subject)?.[1];
  if (ordinal) {
    const numbers='零一二三四五六七八九';
    const digit=s=>numbers.indexOf(s.replace('两','二').replace('〇','零'));
    let total=0,part=0;
    for (const ch of ordinal) {
      if (ch==='十' || ch==='百') {total+=(part || 1)*(ch==='十'?10:100);part=0;}
      else part=digit(ch);
    }
    return (/^\d+$/u.test(ordinal)?Number(ordinal):total+part)===selectedPage;
  }
  if (/(?:下|次)页/u.test(subject)) return page+1===selectedPage;
  if (/(?:上|前)页/u.test(subject)) return page-1===selectedPage;
  return page===selectedPage || /本(?:文件|册|份)/u.test(subject);
}

// 一条声明可以位于实际值格、金额表头或表外说明。数值所在位置不能代替单位所在位置。
const address=p=>[p.table,p.area,p.row ?? p.line,p.column].join('/');
function agreeingUnit(first,next) {
  if (first && next && first.digits!==next.digits) throw amountScopeError(next.location);
  return first ?? next;
}
export function returnMoneyEvidence(references,fields) {
  const hasUnitPlan=references!==undefined;
  const pending=new Set(references);
  const byAddress=new Map();
  for (const ref of pending) {
    const key=address(ref);
    if (!byAddress.has(key)) byAddress.set(key,[]);
    byAddress.get(key).push(ref);
  }
  const facts=new Map(),unitColumns=new Map(),verified=new Set(),citedRowScopes=new Set();
  const currencies=new Set(),missingCurrencies=new Map();
  function record(scope,digits,location,{rowOnly=false,belongs=true}={}) {
    if (digits===null) return false;
    if (!scope || !belongs || (scope!=='table' && !fields.includes(scope))) throw amountScopeError(location);
    // 单个单位列混印尺度仍须待核。不同列的逐行声明在实际覆盖同一金额时互核。
    const group=rowOnly?unitColumns:facts, key=rowOnly?location.column:scope;
    group.set(key,agreeingUnit(group.get(key),{digits,location}));
    let cited=false;
    for (const ref of byAddress.get(address(location)) ?? []) if (ref.appliesTo===scope) {
      pending.delete(ref);
      (rowOnly?citedRowScopes:verified).add(scope);
      cited=true;
    }
    return cited;
  }
  function measure(value,scope,location,options={}) {
    const digits=denomination(value,location,options);
    const cited=record(scope,digits,location,options);
    if (options.currencyOnly && !options.rowOnly && options.belongs!==false) currencies.add(scope);
    if (options.rowOnly && digits!==null) return {scope,digits,cited,location};
  }
  function requireCurrency(scope,location) {
    if (!missingCurrencies.has(scope)) missingCurrencies.set(scope,location);
  }
  function finish() {
    for (const ref of pending) throw amountScopeError(ref);
    for (const [scope,location] of missingCurrencies) {
      if (!currencies.has('table') && !(scope==='table' ? fields.every(f=>currencies.has(f)) : currencies.has(scope)))
        throw amountScopeError(location);
    }
    const common={}, usableFields=new Set();
    const table=facts.get('table');
    for (const field of fields) {
      const fact=agreeingUnit(table,facts.get(field));
      if (!fact) continue;
      common[field]=fact;
      const cited=verified.has(field) || verified.has('table');
      const yearTotal=field==='generalYtd' || field==='refundYtd';
      if (fact.digits!==yuanDigits && !cited && (!hasUnitPlan || yearTotal))
        throw amountScopeError(fact.location);
      if (cited || (!hasUnitPlan && fact.digits===yuanDigits)) usableFields.add(field);
    }
    return rowUnits=>{
      const result={};
      for (const field of fields) {
        let printed=common[field], canUse=usableFields.has(field), uncitedNonYuan;
        for (const unit of rowUnits) {
          if (unit.scope!=='table' && unit.scope!==field) continue;
          // 先核对同一金额实受的所有声明，再判断依据是否齐全。漏引也不能掩盖冲突。
          printed=agreeingUnit(printed,unit);
          const usesReferences=citedRowScopes.has(unit.scope);
          if (unit.cited || (!usesReferences && unit.digits===yuanDigits)) canUse=true;
          if (!usesReferences && unit.digits!==yuanDigits) uncitedNonYuan=unit;
        }
        if (canUse) result[field]=printed.digits;
        else if (!common[field] && uncitedNonYuan) throw amountScopeError(uncitedNonYuan.location);
      }
      return result;
    };
  }
  return {measure,requireCurrency,finish};
}

const measuredSubject=/一般(?:计税)?项目|普通项目|即征即退|(?:[本全整该此](?:申报|报)?表|主表|表内|表中)|金额|税额|税款|数字|数值|数据|货币|币种|口径|尺度|单位/u;
const limitedAssertion=/不|非|若|假设|如果|例如|举例|示例|可选|或者|或用|也可|除外|除.*以外|仅限|部分|分别|历史|上期|上月|上年同期|另表|附表/u;
const concreteUnit=/(?:[元圆圓]|(?:人民币|[:=为是以按用])分)(?=$|[,、.:;()/]|为|计|列|填|的|作|表|与|和|但|或)/u;
const measuring=/(?:单位|口径|尺度|币种|币别)(?:[:=]|为|是)|列示|计量|计价|填列|换算/u;
const bareMoney=/^(?:人民币|CNY|RMB)?(?:[十百千万亿萬]?元|[角分]|[a-z]{3})$/iu;
export const isBareReturnUnit=value=>bareMoney.test(norm(value));
const otherSubject=/^(?:受托|代理|代办|对方|客户|供应商|购方|销方|商品|货物|数量|包装|装箱|上期|上月|上年同期|历史|例如|示例|举例)/u;
// 先辨认单位，再核实单位前的主语与度量关系。不能仅因整句中出现“万元”便授权换算。
const unitPhrase=/^(.+?)(?:的)?(?:金额|货币|计量|计价|度量|标示|显示|列示|单位|尺度|口径|统一|均)*(?:为|是|[:=]|以|按|用|采用|使用)((?:人民币|CNY|RMB)?(?:万元|元|分))(?:整)?$/iu;

// 依据声明实际写出的主语确定覆盖范围。无法解释的金额声明交回原位置，不用计划填补原意。
export function readMoneyStatement(raw,location,context,evidence) {
  const text=norm(raw).replace(moneyNote,'');
  const monetarySubject=measuredSubject.test(text);
  let found=false,unexplained=false;
  for (const clause of text.split(/[;。\n]/u).filter(Boolean)) {
    const labeled=/^([^:=]*?)((?:金额|货币|计价|计量|税额|税款)*(?:单位|币种(?:代码)?|币别|币制|货币(?:代码|种类)))(?:[:=]|为)(.+)$/u.exec(clause);
    const prose=/^(.+?)(?:均|统一|一律|全部)?(?:以|按照|按|采用|使用|用)(.+?)(?:为(?:计量|金额)?单位|列示|填列|填报|计量|计价|列报|表示)(.*)$/u.exec(clause);
    const simple=unitPhrase.exec(clause);
    const statement=labeled ?? simple ?? prose;
    if (statement) {
      const subject=statement[1], scope=declaredScope(subject);
      if (scope || printedForm.test(subject)) {
        // 同格的后半句也可能限定前一句，不让前一句独立授权折算。
        if (limitedAssertion.test(text)) throw amountScopeError(location);
        const suffix=statement===prose ? prose[3] : '';
        if (suffix && !/^[,、(]/u.test(suffix)) throw amountScopeError(location);
        evidence.measure(labeled ? labeled[3] : statement[2]+suffix,scope,location,{
          belongs:belongsToReturn(subject,context),currencyOnly:Boolean(labeled && currencyLabel.test(labeled[2])),requireValue:true});
        found=true;
        continue;
      }
    }
    if (otherSubject.test(clause) && !/本(?:申报|报)?表|本期|一般(?:计税)?项目|即征即退/u.test(clause)) continue;
    if (/数量|件数|页数|份数|重量|体积/u.test(clause) && !/金额|税额|税款|币种|一般项目|即征即退/u.test(clause)) continue;
    // 未能认定范围的原文也可能否定“元”的默认读法，例如自由表注只写“度量口径是万元”。
    const basis=clause.replace(precision,'');
    if (hasUnsupportedMoneyUnit(basis,'text') || (monetarySubject && (statement || concreteUnit.test(basis) ||
        /(?:单位|口径|尺度|币种|币别)(?:[:=]|为|是)/u.test(basis))) ||
        ((monetarySubject || measuring.test(basis) || bareMoney.test(basis)) && hasUnsupportedMoneyUnit(basis,'money')) ||
        (/本期|本表/u.test(clause) && /上述|前述|所述/u.test(clause) && limitedAssertion.test(clause)))
      throw amountScopeError(location);
    if (basis.replace(/[(),、]/gu,'')) unexplained=true;
  }
  // 共用一个原位置的补充条件须有明确含义，不能只验证其中能够匹配的一个短句。
  if (found && unexplained) throw amountScopeError(location);
  return found;
}
