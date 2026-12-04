import {statementAccountRole} from './bank-statement-account.mjs';

// 结单的币种和数值单位可以分别声明。附注中的每个计量说明都须成立。
const traditional = {額:'额',餘:'余',幣:'币',單:'单',數:'数',據:'据',為:'为',計:'计',註:'注',說:'说',
  萬:'万',億:'亿',錄:'录',載:'载',記:'记',顯:'显',統:'统',欄:'栏',發:'发',結:'结',賬:'账',帳:'账',圓:'圆',換:'换',應:'应',
  貨:'货',種:'种',別:'别',報:'报',貸:'贷',費:'费',對:'对',戶:'户',號:'号',銀:'银',匯:'汇',現:'现',
  稱:'称',點:'点',標:'标',儲:'储',隱:'隐',兩:'两',總:'总',電:'电',細:'细',證:'证',實:'实',簡:'简'};
const traditionalCharacters = new RegExp('[' + Object.keys(traditional).join('') + ']','gu');
export const statementDeclarationText = value => String(value ?? '').normalize('NFKC')
  .replace(traditionalCharacters, c => traditional[c])
  .replace(/([^\s])\s+(?=(?:本方|我方|己方|本表|本单|开户|银行|账户|账号|卡号|金额|计量|币种|交易|结算|单位|货币)[\p{Script=Han}]{0,12}\s*[:=])/gu,'$1;')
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
const unitAssignment = /(?:单位|\bunits?)\s*(?:为|是|[:=]|of\b)\s*(.+)$/iu;

// 名称中也可能含有 USD、元、分。先剥离有名称标签或完整公司后缀的实体，保留同一行另一方的独立声明。
const namedEntity = /(?:开户银行|开户行|银行名称|户名|客户名称|企业名称|公司名称|单位名称|机构名称|(?:bank|account|company|customer|enterprise|entity)\s+name)\s*[:=]\s*/iu;
const nextField = /(?:[;；|｜,，]|(?:(?:本(?:表|期|单|方|户)|我方|结单|账户|记账|结算)?(?:金额|计量|货币|计价|币种|币别|收支|余额|发生额)|\b(?:our|statement|amount|balance|currency|denomination|units?)\b)\s*(?:单位|口径|币种|货币|代码)?\s*[:=])/iu;
const cjkCompany = /(?:(?!(?:本方|我方|账户|对账单|结单|交易明细|金额单位|币种))[^\s:;|,()[\]{}]){1,75}?(?:有限责任公司|股份有限公司|有限公司|股份公司|公司|合伙企业|分行|支行)/gu;
const latinCompany = /(?:\b(?!(?:account|statement|currency|denomination|amounts?|units?|and)\b)[a-z][a-z'.&-]*[ \t]+){1,12}(?:limited|ltd\.?|inc\.?|llc|plc|corp\.?|corporation|company)\b\.?/giu;
const issuerBank = /(?:(?!(?:本方|我方|账户|存款|活期|定期|交易|币种|对账单|结单))[\p{Script=Han}A-Za-z·]){2,60}银行/gu;
const bankMasthead = /(^|[;；|｜—–])\s*((?:(?!(?:account|statement|currency|units?)\b)[a-z][a-z'.&-]*\s+){1,10}(?:bank|credit union)|bank\s+of\s+(?:(?!(?:account|statement|currency|units?)\b)[a-z][a-z'.&-]*\s*){1,6})(?=\s*(?:$|[;；|｜—–]))/giu;
const localNote = /^\s*(?:(?:原始|交易)?(?:对方|对手方?|交易对手)|收款人|付款人|手续费|服务费|佣金|counterparty\b|beneficiary\b|payee\b|payer\b|(?:service\s+|processing\s+)?fees?\b|commission\b)/iu;
const ownField = /(?:本方|我方|本表|本单|本账户|本期(?:金额|发生额|收支|余额)|\bour\s+(?:account|amounts?|balances?|currency)|\bstatement\s+(?:amounts?|balances?|currency))/iu;

function withoutNameField(part) {
  const account = /^(.{1,160}?)\s*[:=#]\s*[\d*●•×][\d*●•× -]*\s*$/u.exec(part.trim());
  if (account && !/(?:币种|金额|单位|[元圆币\p{Sc}]|\b(?:currency|amount|units?)\b)/iu.test(account[1]) &&
      (!titleAnchor.test(account[1]) || /^(?:本(?:次|期|张)?|该|此)?(?:结单|对账单|账单)(?:所[属有]|对应|绑定)/u.test(account[1])) &&
      statementAccountRole(account[1])) return '';
  const name = namedEntity.exec(part);
  if (!name) return part;
  const rest = part.slice(name.index + name[0].length);
  const next = nextField.exec(rest);
  return part.slice(0,name.index) + (next ? rest.slice(next.index) : '');
}

export function statementUnitContextText(value) {
  const text = statementDeclarationText(value);
  // 括注和并列字段分别归属。名称之后再次出现的本方单位仍交给计量校验。
  return text.replace(bankMasthead,'$1').replace(/\(([^()]*)\)/gu, (_, note) =>
    localNote.test(note) && !ownField.test(note) ? '' : '(' + withoutNameField(note) + ')')
    .split(/[;；|｜]/u).map(part => withoutNameField(part).replace(cjkCompany,' ').replace(latinCompany,' ')
      .replace(issuerBank, issuer => /^[A-Za-z]{3}银行$|(?:元|币|镑|法郎)银行$/u.test(issuer) ? issuer : '银行')
      .replace(/\(\s*\)/gu,'').trim()).filter(Boolean).join(';');
}

const localLabel = /^(?:(?:本|全|整|该|此)(?:对账单|结单|账单|报表|表|单|期|次|方|户|币|账户)|我方|账户|发生额|数值|数据|金额|余额|货币|入账|记账|交易|计价|结算|原币|本币|报表|收支|借方|贷方|收入|支出|记数|计数|计量|列示|列报|统计|显示|的)*(?:单位|口径|币种(?:代码)?|币别|货币(?:代码)?|(?:隐含|隐式|定点)(?:小数位(?:数)?|精度|尺度|比例|缩放(?:因子)?))$/u;
const englishLabel = /^(?:(?:our|this|the|account|statement|reported|reporting|original|settlement|transaction|amount|balance|monetary|measurement|debit|credit|numeric)\s+)*(?:units?(?:\s+of\s+(?:account|measure(?:ment)?))?|currency(?:\s+code)?|ccy|denomination|(?:implied|implicit|fixed[- ]point)\s+(?:scale|precision|decimal(?:\s+places?)?))$/iu;
const conversionHeading = /^(?:(?:本方|我方|本表|本单|本期|整表|所列|表内|显示|列示|数值|金额|余额|发生额|计量|货币|计价|单位|的|及|和|与|、)*(?:换算|折算|转换|折合)(?:单位|关系|标准|规则|口径|方式|因子|系数|倍率|比例|比率|比值|说明|表)?|(?:(?:our|this|statement|display(?:ed)?|printed|report(?:ed|ing)?|amount|monetary|value|unit|denomination|scale)\s+)*(?:conversion|equivalence|scaling)(?:\s+(?:units?|factor|ratio|rate|basis|rule|legend))?)$/iu;

export function isStatementUnitLabel(value) {
  const text = statementDeclarationText(value).replace(/[:=]\s*$/u,'').trim();
  if (!text || text.length > 130 || localNote.test(text)) return false;
  const parts = text.split(/[()[\]]/u).map(v => v.trim()).filter(Boolean);
  return parts.length > 0 && parts.every(part => localLabel.test(part) || englishLabel.test(part) || conversionHeading.test(part));
}

// 标题中的币种可以在账户类型的任一侧。去掉结单、账户产品、日期和版式后，剩余的计价词必须都能解释。
const titleAnchor = /对账单|结单|银行账单|(?:交易|账户|银行|资金|现金管理)(?:交易)?(?:明细|流水|清单|记录)|\b(?:(?:bank|account)\s+statement|statement\s+of\s+account|transaction\s+(?:history|details?|statement)|account\s+activity)\b/iu;
const titleNouns = /(?:对账单|结单|银行账单|明细(?:表|单)?|流水(?:表|单)?|清单|记录|报表|(?:活期|定期|通知|协定|基本|一般|专用|临时|资金|现金|结算|储蓄|往来|存款|贷款|结存|企业|对公|个人|普通|综合|标准|账户|开户|本期|交易|管理|银行|电子(?:回单|版)?|纸质版|打印版|原件|正本|副本|续页|含摘要|样本|样例|月份|月度|季度|年度)(?:账户)?|(?:计价|计量|货币|金额|本方|我方)?(?:单位|币种|币别|货币)(?:代码)?)/gu;
const englishTitleNouns = /\b(?:bank|account|statement|of|the|transaction|details?|history|activity|balances?|demand|current|checking|savings?|deposit|term|business|corporate|personal|ordinary|monthly|quarterly|annual|electronic|copy|continued|original|currency(?:\s+code)?|denomination|units?)\b/giu;
const periodOrPage = /(?:\d{4}(?:[-./年]\d{1,2}(?:[-./月]\d{1,2}日?|月)?|年)?|第[\d一二三四五六七八九十]+页|\bpage\s+\d+(?:\s+of\s+\d+)?\b)/giu;
const threshold = /超过|超出|大于|低于|小于|不少于|限额|上限|\b(?:limits?|thresholds?|exceeds?|greater than|less than|in excess of)\b/iu;
const titlePunctuation = /[\s()[\]{}【】〔〕“”"'：:=;；,，、|｜·—–\-/]+/u;
const titlePresentation = /汇入|汇出|收款|付款|收付|入账|出账|进账|转账|来账|往账|本外币|封面|首页|附页|附录|目录|签章页|含?摘要|\b(?:cover|sheet|summary|contents|annex|appendix|incoming|outgoing|receipts?|payments?)\b/giu;
const denominationSlot = /(?:活期|定期|通知|协定|储蓄|基本|一般|专用)(?:存款)?账户|存款账户|账户(?:对账单|结单)|(?:币种|币别|货币|计价|计量|单位)|[(【\[]|\b(?:demand|checking|current|savings?|deposit)\s+accounts?\b/iu;
const denominationWord = /[元圆币\p{Sc}]|^(?:分|角|厘|毫)|\b(?:cents?|minor|units?|tokens?|points?)\b/iu;
const currencyKey = text => text.toLowerCase().replace(/[\s\p{P}]/gu,'');
const currencyNames = new Set();
for (const locale of ['zh-CN','zh-TW','en']) {
  const names = new Intl.DisplayNames(locale,{type:'currency'});
  for (const code of Intl.supportedValuesOf('currency')) {
    if (code !== 'CNY') currencyNames.add(currencyKey(statementDeclarationText(names.of(code))));
  }
}
const titleUnitPredicate = /本表|本单|所列|实际|发生额|余额|金额|收支|均|全部|本|按|以|为|列示|列报|计列|作为|计量|表示|\b(?:all|are|is|in|as|shown|stated|displayed|expressed|amounts?|figures?)\b/giu;

export function statementTitleUnit(value) {
  let declared;
  for (const clause of statementUnitCells([value])[0].split(/[;；|｜]/u)) {
    let text = statementUnitContextText(clause);
    const title = titleAnchor.exec(text);
    if (!title) continue;
    const prose = statementScaleNote(text);
    if (prose === 'unsupported') return prose;
    if (prose === 'CNY') declared = prose;
    const notice = /(?:单笔|每笔|每次|交易金额)?(?:超过|超出|大于|低于|小于|不少于|限额|上限)|(?:须|请|如需|提供|示例说明|\b(?:please|must|if|threshold|limit)\b)/iu.exec(text);
    if (notice) {
      if (notice.index < title.index + title[0].length) continue;
      text = text.slice(0, notice.index);
    }
    let residue = text.replace(periodOrPage,' ').replace(titlePresentation,' ').replace(titleNouns,' ').replace(englishTitleNouns,' ');
    if (prose === 'CNY') residue = residue.replace(titleUnitPredicate,' ');
    const terms = residue.split(titlePunctuation).filter(Boolean);
    if (!terms.length) continue;
    if (terms.some(term => !yuan.test(term) && !/^Chinese$/iu.test(term))) {
      if (denominationSlot.test(text) || denominationWord.test(residue) || currencyNames.has(currencyKey(residue)) ||
          terms.some(term => /^[A-Z]{3}$/u.test(term))) return 'unsupported';
      continue;
    }
    if (terms.some(term => yuan.test(term))) declared = 'CNY';
  }
  return declared;
}

// 手续费或交易对手可以使用自己的币种。一行混有多种声明时，仅移开明确属于对方的那一项。
export function statementUnitCells(cells) {
  const result = [];
  let otherValue = false;
  for (const cell of cells) {
    const kept = [];
    const parts = statementDeclarationText(cell).split(/([;；|｜，,])(?!\d{3}\b)/u);
    let otherClause = false;
    for (let i=0; i<parts.length; i+=2) {
      let clause = parts[i].trim().replace(noteStart,'');
      if (!clause) continue;
      if (i && !/^[,，]$/u.test(parts[i-1])) otherClause = false;
      if (localNote.test(clause)) {
        const own = ownField.exec(clause);
        if (!own) {
          otherClause = true;
          otherValue = /(?:单位|币种|币别|货币|currenc(?:y|ies)|units?)\s*[:=]?$/iu.test(clause) ||
            conversionHeading.test(clause.replace(localNote,'').trim());
          continue;
        }
        clause = clause.slice(own.index);
      }
      if (ownField.test(clause)) { otherValue = false; otherClause = false; }
      if (otherClause && (displayedTerm.test(clause) || conversionWords.test(clause))) continue;
      otherClause = false;
      if (otherValue) {
        otherValue = false;
        if (displayedTerm.test(clause) && conversionWords.test(clause)) continue;
        if (/^(?:[\p{Script=Han}]{1,8}|[A-Za-z]{1,12}(?:\s+[A-Za-z]{1,12}){0,2})$/u.test(clause) &&
            !/(?:单位|币种|余额|收支|收入|支出|账号|卡号|\b(?:amount|balance|currency|unit|account)\b)/iu.test(clause)) continue;
      }
      kept.push(clause);
    }
    result.push(kept.join(';'));
  }
  return result;
}

function literalYuan(text) {
  const quotes = {'“':'”','‘':'’','「':'」','『':'』','"':'"',"'":"'"};
  const names = text.trim().split(/[()[\]]/u).map(s => {
    const t = s.trim();
    return quotes[t[0]] && quotes[t[0]] === t.at(-1) ? t.slice(1,-1).trim() : t;
  }).filter(Boolean);
  return names.length > 0 && names.every(name => yuan.test(name));
}

// 显示精度只描述印在纸上的普通小数。隐含小数点或整数缩放则必须重新解释原值，不能按元入账。
const displayPrecision = [
  // 完整的显示声明表示原件已印出小数点。待补或有条件的说明仍须核实。
  /^(?:(?:数值|金额|显示|打印)格式\s*[:=]\s*)?(?:(?:本表|本单|本期|本方|本页|所列|所有|全部|各项|各笔|交易|发生额|收支|金额|余额|数值|及|和|与|的|、|均|都|明确|完整|如实|实际|已|始终|原样)\s*)*(?:保留|显示|打印|列出|印出)(?:了)?小数点$/gu,
  /(?:(?:并且?|且|已)\s*)?(?:采用|使用|按|以|保留|显示(?:精度)?(?:至|为)?|精确(?:到|至)|四舍五入(?:到|至))\s*(?:小数点后)?\s*[\d零一二两三四五六七八九十]+位(?:小数)?\s*(?:格式|显示|列示|打印|保留)?/gu,
  /(?:小数点后)?[\d零一二两三四五六七八九十]+位小数(?:均|已|实际|明确|完整)*(?:显示|列示|打印|保留)|小数点(?:明确)?(?:显示|保留)|(?:明确|完整|如实)(?:列出|显示|打印)小数点/gu,
  /\b(?:and\s+)?(?:rounded|expressed|displayed|shown|printed|formatted|reported|retained)\s+(?:to|with)\s+(?:\d+|one|two|three|four|five|six)\s+(?:(?:decimal|fractional)\s+(?:places?|digits?)|decimals?|d\.p\.)/giu,
  /\b(?:\d+|one|two|three|four|five|six)\s+(?:decimal|fractional)\s+(?:places?|digits?)\s+(?:are\s+)?(?:actually\s+|explicitly\s+)?(?:shown|printed|displayed|retained)\b/giu,
  /\bdecimal\s+(?:point|separator)\s+(?:is\s+)?(?:(?:always|explicitly)\s+)?(?:printed|shown|included|not\s+omitted)\b/giu,
];
const explicitPoint = /(?:不予|没有|未|不|无需)(?:省略|隐藏|略去)小数点|小数点(?:未|不)(?:省略|隐藏)|\b(?:do(?:es)?\s+not|never)\s+(?:omit|suppress)\s+(?:the\s+|an?\s+)?decimal\s+(?:point|separator)\b|\bdecimal\s+(?:point|separator)\s+(?:is\s+)?not\s+(?:omitted|suppressed)\b/giu;
const representation = /小数|定点|浮点|定标|精度|缩放|缩尺|分数(?:部分|位)|比例因子|有效(?:数字|位数)|(?:末|后|尾|低)\S{0,8}位.{0,16}(?:角分|为分|表示分)|\b(?:decimals?|fractions?|fractional|precision|scal(?:e|ed|ing)|fixed[- ]point|floating[- ]point|significant\s+digits?)\b/iu;
const encodingOperation = /编码|解码|还原|隐[含式]|省略|未打印|缩放|\b(?:encod\w*|decod\w*|implied|implicit|omitted|suppressed|scale[ds]?)\b/iu;
const negative = /未|不|没有|缺少|无法|禁止|无|\b(?:no|not|never|without|absent)\b/iu;
const qualifiedPrecision = /未知|不详|待定|异常|错误|仅(?:限|在|对)|只(?:在|对)|\b(?:unknown|uncertain|except|unless|only\s+(?:on|in|for))\b/iu;
const nonAmountSubject = /利率|汇率|税率|费率|日期|年月日|时间戳|时间格式|参考号|流水号|账号|编号|图像|版式|字体|页码|\b(?:date|timestamp|font|pagination|reference number|(?:interest|exchange|tax|fee)\s+rates?)\b/iu;
const moneyField = /发生额|收支|交易金额|金额|余额|收入|支出|借方|贷方|\b(?:amounts?|balances?|debits?|credits?|monetary\s+entries)\b/iu;
const clearedPrecisionLabel = /^(?:(?:显示|打印|格式)?精度|小数位数|(?:display\s+|printed\s+)?precision)\s*[:=]\s*(?:(?:实际|本表|金额|余额|数值|的|及|和|\b(?:the|all|printed|amounts?|balances?|values?|are|and)\b)\s*)*$/iu;
const amountLegend = /(?:金额|收支|发生额|余额|收入|支出|借方|贷方|\b(?:amounts?|balances?|debits?|credits?))\s*[([【]([^()\]】]+?)[)\]】]/giu;
const explicitRatio = /(?:[=＝].*|(?:表列|显示|原始|原始数值|列示|printed|displayed|raw)\s*(?:数值|额|金额|value|amount)s?\s*)[*/÷×]\s*\d|(?:\d+\s*\/\s*\d+)\s*(?:元|yuan)|\bsmallest\s+(?:currency|monetary)\s+unit\b/iu;

// 先判断原件是否在定义“一个显示单位值多少钱”。只有两侧明确、数量完全相同的人民币元等式能证明原值。
const displayedTerm = /(?:(?:表内|表列|列示|所列|原始|打印|显示|记录|计量)(?:的)?(?:数值|金额|单位|刻度|数|值)|(?:每(?:一|个)?|[\d一二两十百千]+)\s*(?:个)?(?:表内|结单|打印|显示|计量)?(?:单位|格|点|档|刻度)|\b(?:each|per|one|a|an|[\d.]+)\s+(?:(?:displayed|printed|reported|raw|table|statement|accounting|counting)\s+)*(?:units?|ticks?|steps?|cells?|counts?|points?)\b|\b(?:displayed|printed|raw)\s+(?:values?|amounts?|units?)\b)/iu;
const conversionWords = /[=≡≈↔⇔÷×]|相当|相等|等[于值价同]|换算|折算|折合|对应|代表|抵作|记作|折为|合为|\b(?:equals?|equivale\w*|conver\w*|represents?|corresponds?|stands?\s+for|worth|counts?\s+as|per)\b/iu;
const exactLink = /(?:相当于|等同于|等价于|等于|对应(?:于)?|代表|折合(?:为)?|换算为|记作|折为|抵作|为|是|≡|=|\b(?:(?:is|are)\s+(?:equal|equivalent)\s+to|equals?|equates?\s+to|corresponds?\s+to|represents?|stands?\s+for|(?:is|are)\s+worth|is|are)\b)/iu;
const currencyTerm = /[元圆角厘毫]|\d\s*分(?:[^\p{Script=Han}]|$)|人民币|\p{Sc}|\b(?:yuan|renminbi|CNY|RMB|fen|jiao|cents?|dollars?|euros?|pounds?)\b/iu;
const quantity = /[\d零一二两三四五六七八九十百千万亿]|每|\b(?:each|a|an|one|two|ten|hundred|thousand)\b/iu;
const conversionIntro = /^(?:(?:本方|我方|本表|本单|本期|表中|所列|其中|实际|全部|所有|金额|数值|余额|发生额|收支|计量|单位|说明|注|交易|和|及|与|的|、)|\s|\b(?:all|our|this|statement|reported|amounts?|balances?|and|values?|figures?|notes?)\b)+$/iu;

function countKey(value) {
  if (/^(?:每|一|each|one|a|an)$/iu.test(value)) return '1';
  const [integer, fraction=''] = value.split('.');
  const whole = integer.replace(/^0+(?=\d)/u,'');
  const rest = fraction.replace(/0+$/u,'');
  return rest ? whole + '.' + rest : whole;
}

function printedCount(text) {
  text = text.replace(/^(?:本方|我方|本表|本单|本期)(?:所列)?(?:的)?\s*|^(?:on (?:this|our) statement[,:]?\s*|our\s+)/iu,'');
  const zh = /^(每(?:一|1)?|一|\d+(?:\.\d+)?)\s*(?:个|份)?(?:表内|结单|列示|所列|原始|显示|打印|计量|记账)*(?:单位|格|点|档|刻度)$/u.exec(text);
  if (zh) return countKey(zh[1].startsWith('每') ? '每' : zh[1]);
  const en = /^(each|one|a|an|\d+(?:\.\d+)?)\s+(?:(?:displayed|printed|reported|raw|table|statement|accounting|counting)\s+)*(?:units?|ticks?|steps?|cells?|counts?|points?)$/iu.exec(text);
  return en ? countKey(en[1]) : undefined;
}

function yuanCount(text) {
  const suffix = /^(?:(?:人民币|CNY|RMB)\s*)?(一|\d+(?:\.\d+)?|a|one)\s*(?:人民币[元圆]|[元圆]|(?:Chinese\s+)?yuan|renminbi(?:\s+yuan)?|CNY|RMB)$/iu.exec(text);
  if (suffix) return countKey(suffix[1]);
  const prefix = /^(?:人民币|CNY|RMB)\s*(一|\d+(?:\.\d+)?|one)$/iu.exec(text);
  return prefix ? countKey(prefix[1]) : undefined;
}

export function statementConversionUnit(value) {
  const scoped = statementUnitContextText(statementUnitCells([value])[0]);
  let labelled = false;
  const operands = [];
  const parts = scoped.split(/[。；;！!\n,:，：|]/u).map(part => part.trim().replace(/[.]$/u,'').trim()).filter(Boolean);
  for (const [i,text] of parts.entries()) {
    if (conversionHeading.test(text)) {
      // 右侧必须有本标签的值。上一字段的“人民币”和紧随其后的另一个字段都不能冒充换算依据。
      if (!parts[i+1] || isStatementUnitLabel(parts[i+1])) return 'unsupported';
      labelled = true;
    }
    else if (!conversionIntro.test(text)) operands.push(text);
  }
  const text = operands.join(' ');
  if (labelled && literalYuan(text) && /[元圆]|\byuan\b/iu.test(text)) return 'CNY';
  const displayed = displayedTerm.test(text);
  if (!labelled && ((nonAmountSubject.test(text) && !moneyField.test(text)) ||
      (threshold.test(text) && !displayed))) return undefined;
  const match = exactLink.exec(text);
  const left = match && text.slice(0,match.index).trim(), right = match && text.slice(match.index + match[0].length).trim();
  const rate = /^(.+?)\s*(?:\bper\b|\/)\s*(.+)$/iu.exec(text);
  const denominator = rate?.[2].trim();
  const rateCount = denominator && (printedCount(denominator) ?? printedCount('一' + denominator) ?? printedCount('one ' + denominator));
  const writtenPrecision = representation.test(text) && !currencyTerm.test(text) && !conversionWords.test(text);
  const stated = displayed && !writtenPrecision && (currencyTerm.test(text) && quantity.test(text) || match || conversionWords.test(text)) ||
    match && conversionWords.test(match[0]) && currencyTerm.test(text) && quantity.test(left) && quantity.test(right) ||
    rateCount && currencyTerm.test(rate[1]);
  if (!labelled && !stated) return undefined;
  if (rateCount && rateCount !== '0' && rateCount === yuanCount(rate[1].trim())) return 'CNY';
  if (match) {
    const leftCount = printedCount(left);
    const [printed, money] = leftCount !== undefined ? [leftCount, yuanCount(right)] : [printedCount(right), yuanCount(left)];
    if (printed && printed !== '0' && printed === money) return 'CNY';
  }
  return 'unsupported';
}

// 自由文本只在明确说明数值口径时进入本判断；如「单笔超过十万元须提供附单」是业务条件。
export function statementScaleNote(value) {
  let declared;
  const parts = statementUnitContextText(statementUnitCells([value])[0]).split(/[。；;！!\n]|[，,](?!\d{3}\b)/u);
  const conversions = parts.map(statementConversionUnit);
  // 句读可以隔开主语、等号和两侧数量。若单段未能组成完整等式，再核对整条原文。
  if (!parts.some((part,i) => conversions[i] && !conversionHeading.test(part.trim()))) {
    const complete = statementConversionUnit(value);
    if (complete === 'unsupported') return complete;
    if (complete === 'CNY') declared = complete;
  }
  for (const [i,part] of parts.entries()) {
    let note = part.trim().replace(noteStart,'').replace(/[.。]\s*$/u,'').trim();
    if (!note || balanceDate.test(note)) continue;
    if (conversionHeading.test(note)) {
      const next = parts[i+1]?.trim();
      if (!next || statementConversionUnit(note + ': ' + next) !== 'CNY') return 'unsupported';
      continue;
    }
    if (conversions[i] === 'unsupported') return 'unsupported';
    if (conversions[i] === 'CNY') { declared = 'CNY'; continue; }
    const amountScope = !nonAmountSubject.test(note) || moneyField.test(note);
    const compareOnly = threshold.test(note) && !encodingOperation.test(note);
    note = note.replace(explicitPoint,' ');
    // 先辨别否定，再移走肯定的印刷精度说明。这样「未按两位小数显示」不能被截成一次正向证明。
    if (amountScope && !compareOnly && representation.test(note) && (negative.test(note) || qualifiedPrecision.test(note))) return 'unsupported';
    const beforeDisplay = note;
    for (const display of displayPrecision) note = note.replace(display,' ');
    note = note.replace(/(?:并且?|且|and|with)\s*$/iu,'').trim();
    if (note !== beforeDisplay.trim() && clearedPrecisionLabel.test(note)) continue;
    // 其余有关小数、缩放、精度或分数位的说明均需核实。独立数值说明可没有“金额”主语。
    if (amountScope && !compareOnly && (representation.test(note) || explicitRatio.test(note))) return 'unsupported';
    const label = /^(.{1,100}?)\s*[:=]\s*(.+)$/u.exec(note);
    if (label && isStatementUnitLabel(label[1])) {
      if (!literalYuan(label[2])) return 'unsupported';
      declared = 'CNY';
      continue;
    }
    const legend = [...note.matchAll(amountLegend)];
    if (legend.length && !threshold.test(note)) {
      if (legend.some(match => !literalYuan(match[1]))) return 'unsupported';
      declared = 'CNY';
    }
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
