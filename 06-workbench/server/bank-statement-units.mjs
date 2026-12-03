// 结单的币种和数值单位可以分别声明。附注中的每个计量说明都须成立。
const traditional = {額:'额',餘:'余',幣:'币',單:'单',數:'数',據:'据',為:'为',計:'计',註:'注',說:'说',
  萬:'万',億:'亿',錄:'录',載:'载',記:'记',顯:'显',統:'统',欄:'栏',發:'发',結:'结',賬:'账',帳:'账',圓:'圆',換:'换',應:'应',
  貨:'货',種:'种',別:'别',報:'报',貸:'贷',費:'费',對:'对',戶:'户',號:'号',銀:'银',匯:'汇',現:'现'};
const traditionalCharacters = new RegExp('[' + Object.keys(traditional).join('') + ']','gu');
export const statementDeclarationText = value => String(value ?? '').normalize('NFKC')
  .replace(traditionalCharacters, c => traditional[c])
  .replace(/([^\s])\s+(?=(?:本方|己方|开户|银行|账户|账号|卡号|金额|计量|币种|交易|结算|单位|货币)[\p{Script=Han}]{0,12}\s*[:=])/gu,'$1;')
  .replace(/(?<=\p{Script=Han})[ \t\u200b]+(?=\p{Script=Han})/gu,'').trim();
const yuan = /^(?:人民币(?:元|圆)?|(?:CNY|RMB)(?:\s*(?:yuan|[元圆]))?|[元圆]|(?:Chinese\s+|RMB\s+)?yuan|renminbi(?:\s+yuan)?)$/iu;
const financial = /金额|余额|数(?:据|值|字|额)|发生额|交易额|流水|(?:计数|记数|计量|记账|列报|显示|统计)口径|(?:本|全|该)(?:表|单|结单|账单|月结单|报表|对账单|报告|页)|表中|收支|收入|支出|借方|贷方|交易(?:明细|记录)|\b(?:amounts?|balances?|figures?|values?|numbers?|debits?|credits?|transactions?)\b/iu;
const measurement = /(?:为|作(?:为)?)(?:[\s(]*(?:计量|货币|金额|记账))?单位|(?:均|全部|统一|一律|全都)(?:以|按|用|是|为)|(?:金额|余额|数值|数据|发生额|收入|支出)(?:的)?(?:按|以|使用|采用|用|为)|(?:以|按(?:照)?|采用|使用|用).{1,40}?(?:列示|列报|计列|填列|计量|计价|表示|记载|显示|计算|计)|\b(?:minor\s+units?|subunits?|denominat(?:ed|ion)|(?:units?|multiples?)\s+of|(?:shown|stated|expressed|recorded|measured|presented|reported|listed|displayed|rounded|given)\s+(?:in|as|to|using))\b/iu;
const englishIn = /\b(?:amounts?|balances?|figures?|values?|numbers?|debits?|credits?|transactions?)\b.{0,120}\bin\s+(.+)$/iu;
const positiveSimple = /^(?:(?:金额|货币|计量|记账)?单位|(?:计数|记数|计量|记账|列报|显示|统计)口径|(?:交易|结算)?币种|币别|currency(?:\s+code)?|(?:amount\s+)?units?|ccy)\s*[:=为是]?\s*(.+)$/iu;
const noteStart = /^(?:(?:特别|重要)?(?:说明|注(?:意|释)?|备注|提示|附注)|notes?|important|remarks?|disclaimer)\s*[:.=-]\s*/iu;
const numericScale = /[÷×]|(?:乘(?:以)?|除(?:以)?|倍数|放大|缩小)\s*[\d一二十百千万亿]|\b(?:divide|divided|multiply|multiplied|factor|scale\s+of)\b/iu;
const monetaryDescription = /(?:以|按|用|表示|折合|折算|换算|单位)(?:人民币)?[分角厘毫]|(?:人民币)?[分角厘毫](?:为单位|计价|列示|记录|[。.)]|$)|[十拾百佰千仟亿万]元|\b(?:cents?|fen|jiao|minor units?|subunits?|hundreds?|thousands?|millions?|billions?|represents?|hundredths?)\b/iu;
const accountingBasis = /(?:计数|记数|计量|记账|列报|显示|统计)口径\s*(?:为|是|[:=])/u;
const recordedUnit = /(?:以|按(?:照)?|用).{1,40}?(?:记录|记载|记账|记|核算)$/u;
const balanceDate = /^余额(?:为|是|指)(?:上一交易日|交易日|记账日|当日|本日|上日|月|期)(?:初|末|终|开盘|收盘)(?:的)?(?:账户|账面|可用)?余额$/u;
const appliesToOther = /^(?:交易)?(?:对方|对手|对手方|收款人|付款人|手续费|服务费|佣金|counterparty\b|beneficiary\b|payee\b|payer\b|(?:processing\s+|service\s+)?fees?\b|commission\b)/iu;
const alsoOwn = /本(?:方|表|账|户)|发生额|收支|收入|支出|余额|借方|贷方|交易金额|transaction amounts?|balances?|debits?|credits?/iu;
const unitAssignment = /(?:单位|\bunits?)\s*(?:为|是|[:=]|of\b)\s*(.+)$/iu;

// 手续费或交易对手可以使用自己的币种。一行混有多种声明时，仅移开明确属于对方的那一项。
export function statementUnitCells(cells) {
  const result = [];
  let otherValue = false;
  for (const cell of cells) {
    const kept = [];
    for (const part of statementDeclarationText(cell).split(/[;；|｜，,](?!\d{3}\b)/u)) {
      const clause = part.trim().replace(noteStart,'');
      if (!clause) continue;
      if (appliesToOther.test(clause) && !alsoOwn.test(clause)) {
        otherValue = /(?:单位|币种|币别|货币|currenc(?:y|ies)|units?)\s*[:=]?$/iu.test(clause);
        continue;
      }
      if (otherValue) {
        otherValue = false;
        if (/^(?:[\p{Script=Han}]{1,8}|[A-Za-z]{1,12}(?:\s+[A-Za-z]{1,12}){0,2})$/u.test(clause) &&
            !/(?:单位|币种|余额|收支|收入|支出|账号|卡号|\b(?:amount|balance|currency|unit|account)\b)/iu.test(clause)) continue;
      }
      kept.push(part);
    }
    result.push(kept.join(';'));
  }
  return result;
}

function literalYuan(text) {
  const names = text.trim().split(/[()[\]]/u).map(s => s.trim()).filter(Boolean);
  return names.length > 0 && names.every(name => yuan.test(name));
}

// 自由文本只在明确说明数值口径时进入本判断；如「单笔超过十万元须提供附单」是业务条件。
export function statementScaleNote(value) {
  let declared;
  const parts = statementUnitCells([value])[0].split(/[。；;！!\n]|[，,](?!\d{3}\b)/u);
  for (const part of parts) {
    const note = part.trim().replace(noteStart,'').replace(/[.。]\s*$/u,'').trim();
    if (!note || balanceDate.test(note)) continue;
    const subject = financial.test(note), inEnglish = englishIn.exec(note), assigned = unitAssignment.exec(note);
    const unitOfMeasure = /(?:以|按|用).{1,45}?(?:为|作为)[\p{Script=Han}]{0,6}单位/u.test(note);
    const conversion = subject && (numericScale.test(note) || /折算|换算|放大|缩小/u.test(note));
    const measurementClaim = unitOfMeasure || measurement.test(note) || accountingBasis.test(note) ||
      subject && recordedUnit.test(note) || Boolean(inEnglish) || Boolean(assigned) || conversion;
    const describesUnit = measurementClaim || subject && monetaryDescription.test(note);
    if (!describesUnit) continue;
    // 比较某笔是否超过限额不会更改结单金额的计量方式。
    if (!measurementClaim && /超过|超出|大于|低于|小于|不少于|限额|上限|limit|threshold|in excess of/iu.test(note)) continue;
    if (numericScale.test(note)) return 'unsupported';
    const simple = positiveSimple.exec(note);
    if (simple && literalYuan(simple[1])) { declared = 'CNY'; continue; }

    // 仅允许清楚写出的人民币元。单独出现「币种人民币」不足以覆盖另一条以分或万元列示的声明。
    const stated = [...note.matchAll(/(?:以|按照|按|采用|使用|用)\s*(.{1,48}?)(?:为|作(?:为)?)?(?:计量单位|金额单位|列报单位|单位|列示|列报|计列|计量|计价|表示|计算|记载|记录|显示|记账|核算|填列|记|计)(?=$|[、\s(])/gu)]
      .map(match => match[1]);
    if (assigned) stated.push(assigned[1]);
    if (!stated.length && subject) {
      const pred = /(?:金额|余额|数值|数据|收支|发生额)(?:均|皆|全部|统一|一律|全都)?(?:为|是)\s*(.+)$/u.exec(note);
      if (pred) stated.push(pred[1]);
    }
    if (!stated.length && inEnglish) stated.push(inEnglish[1].replace(/^(?:(?:units?|multiples?)\s+of\s+)/iu,''));
    if (!stated.length) {
      const inUnits = /\b(?:expressed|denominated|stated|shown|presented|measured|recorded|listed|given)\s+in\s+(.+)$/iu.exec(note);
      if (inUnits) stated.push(inUnits[1]);
    }
    if (!stated.length || stated.some(text => !literalYuan(text))) return 'unsupported';
    declared = 'CNY';
  }
  return declared;
}
