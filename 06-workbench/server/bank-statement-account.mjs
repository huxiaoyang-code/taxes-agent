import { createHash } from 'node:crypto';

// 按文本保留前导零。尾号、掩码和 Excel 转成数值的账号均不足以核实归属。
export function statementAccountDigest(value) {
  if (typeof value !== 'string') return null;
  const text = value.normalize('NFKC').trim();
  if (!/^\d+(?:[ \u2010-]+\d+)*$/.test(text)) return null;
  const digits = text.replace(/[ \u2010-]/g, '');
  if (digits.length < 8 || digits.length > 34) return null;
  return createHash('sha256').update(digits).digest('hex');
}

const traditional = {帳:'账',賬:'账',帐:'账',戶:'户',號:'号',碼:'码',銀:'银',開:'开',對:'对',轉:'转',匯:'汇',
  結:'结',單:'单',業:'业',個:'个',儲:'储',記:'记',貸:'贷',條:'条',顯:'显',隱:'隐',稱:'称',餘:'余',幣:'币',
  資:'资',關:'关',聯:'联',編:'编',別:'别',識:'识',與:'与',來:'来',實:'实',時:'时',為:'为',僅:'仅',後:'后'};
function accountText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
    .replace(/[帳賬帐戶號碼銀開對轉匯結單業個儲記貸條顯隱稱餘幣資關聯編別識與來實時為僅後]/gu, c => traditional[c])
    .replace(/(?<=\p{Script=Han})[\s\u200b]+(?=\p{Script=Han})/gu, '').trim();
}

// 先辨认所指的角色，再解释金融账户或银行卡这个实体。付款方和收款方都可能随每笔交易改变。
const otherRole = /(?:交易)?(?:对方|对手(?:方)?|往来方)|(?:收|付|汇|受)款(?:人|方|单位|客户)?|(?:转|汇)(?:入|出)|受益人|\b(?:counter[\s-]?part(?:y)?|other\s+party|payee|payer|beneficiary|recipient|receiver|remitter|sender|originator|ordering\s+customer|destination)\b|\b(?:from|to)\s+(?:bank\s+)?(?:account|acct|a\/c|card)\b/iu;
const ownRole = /本方|我方|己方|本人|本户|本单位|本公司|本企业|我司|本司|\b(?:our|own|your|my)\b/iu;
// 账户本身及其账号、卡号、户口号码是同类标识。客户号、税号、开户行行号不是银行账号。
const identifier = /(?:账户?|(?:银行)?卡(?:片)?|户口|存折)(?:\s*[/或及(]\s*(?:账户?|卡|折)\s*\)?)?(?:号码?|编号)|账户(?:标识号?)?|银行卡|户口|开户号码?|(?<!客)户号|\b(?:accounts?|accts?\.?|a\s*\/\s*c|cards?)(?:\s*(?:number|num\.?|no\.?|identifier|id|#))?(?=\b|[^a-z]|$)|\b(?:iban|pan)\b/giu;
const hasIdentifier = new RegExp(identifier.source, 'iu');
const explicitNumber = /账号|账户(?:号码?|编号)|卡(?:片)?(?:号码?|编号)|户号|户口号|\b(?:number|no\.?|identifier|iban|pan)\b|#/iu;
const nonNumber = /(?:账户|银行卡|户口)(?:名称|类型|性质|状态|用途|余额|币种|类别|别名|开户日期|交易|流水|明细|摘要|清单|列表|概览|一览|(?:基本|详细|相关)?(?:信息|资料|说明))|(?:交易明细|交易流水|对账单)|\b(?:account|card)\s+(?:name|type|status|balance|currency|nickname|activity|statement|history|details|summary|transactions?|information|overview|service)\b/iu;
const holderName = /^(?:(?:银行)?账户(?:持有|所有)人(?:姓名|名称)?|(?:(?:bank\s+)?account|card)\s*holder(?:'s)?(?:\s+name)?)$/iu;
const organizationName = /(?:公司|集团|支行|分行|\b(?:inc\.?|corp\.?|ltd\.?|limited|llc))$/iu;
const partial = /掩码|遮(?:挡|盖)|隐藏|脱敏|尾号|末(?:尾|位)|后\s*[0-9零一二三四五六七八九十]+\s*位|部分|截断|\b(?:masked|last\s*[\d\w]+|ending|partial|truncated|suffix)\b/iu;
const zhQualifiers = /本方|我方|己方|本单位|本公司|本企业|本户|本人|本司|我司|本|客户|户主|持卡人|开户人|开户|银行|结算|存款|储蓄|信用|借记|贷记|结单|账单|原始|原本|完整|全量|原|该|个人|企业|单位|公司|人民币|对公|对私|活期|定期|主/gu;
const enQualifiers = /\b(?:own|our|your|my|customer(?:'s)?|client(?:'s)?|holder(?:'s)?|cardholder(?:'s)?|bank|banking|settlement|statement|deposit|savings|current|checking|credit|debit|full|original|primary|corporate|company|main|number|num|no|identifier|the|of)\b/giu;
const nonAccountField = /^(?:(?:金额|货币|计量|记账|交易|结算)?(?:单位|币种|币别)|币种代码|币别|户名|开户(?:行|日期)|银行名称|账户名称|日期|期间|(?:transaction\s+)?currency(?:\s+code)?|ccy|(?:amount\s+)?units?|account\s+name|bank\s+name)$/iu;
const fieldPunctuation = /[\s./_#()[\]【】〔〕“”"'’:：=、|&-]/gu;
const otherSection = new RegExp('^(?:' + otherRole.source + ')$', 'iu');
const ownSection = /^(?:本方|我方|己方|本户|本单位|本企业|本公司|客户|户主|本人|own|our|customer|client|account\s+holder)$/iu;
function sectionRole(value) {
  const text = accountText(value).replace(/[:=]$/u, '').trim()
    .replace(/(?:的)?(?:银行|开户|账户)?(?:基本|详细)?(?:信息|资料|详情|栏目)$|\s+(?:(?:bank|account)\s+)?(?:information|details|info)$/iu, '').trim();
  if (otherSection.test(text)) return 'other';
  if (ownSection.test(text)) return 'own';
  if (/^(?:关联方|第三方|相关方|经办人|代理人|委托方|third\s+party|intermediary)$/iu.test(text)) return 'unclear';
}

function adjacentRows(first, second) {
  return first && second && ((first.row !== undefined && first.sheet === second.sheet && second.row === first.row + 1) ||
    (first.line !== undefined && first.page === second.page && second.line === first.line + 1));
}

const numberLike = /^[\d*x●•×#\s\u2010-]{4,}$/iu;
function reverseAccountFields(rows) {
  const roleAt = (row, col) => row && statementAccountRole((row.accountLabels ?? row.cells)[col]);
  return rows.map((row, index) => {
    const prior = adjacentRows(rows[index - 1]?.location, row.location) ? rows[index - 1] : null;
    const next = adjacentRows(row.location, rows[index + 1]?.location) ? rows[index + 1] : null;
    const priorPrior = adjacentRows(rows[index - 2]?.location, prior?.location) ? rows[index - 2] : null;
    let evidence;
    for (const [i, label] of (row.accountLabels ?? row.cells).entries()) {
      if (!hasIdentifier.test(label)) continue;
      const role = roleAt(row,i);
      if (!role || numberLike.test(accountText(row.cells[i+1])) || numberLike.test(accountText(next?.cells[i]))) continue;
      // 正向没有值时，检查紧邻左侧或上一行的编号。编号已贴着另一个角色或字段时不能替本方作证。
      for (const [source,column,neighborRole,occupied] of [
        [row, i-1, roleAt(row,i-2) || roleAt(prior,i-1), row.cells.slice(0,Math.max(i-1,0)).some(Boolean)],
        [prior, i, roleAt(priorPrior,i) || roleAt(prior,i-1), prior?.cells.some((cell,j) => cell && j !== i)],
      ]) {
        const value = source?.cells[column];
        if (!numberLike.test(accountText(value))) continue;
        if (role === 'other' && (!neighborRole || neighborRole === 'other')) continue;
        (evidence ??= []).push({value, numeric:source.numericColumns?.includes(column), location:source.location,
          role:(neighborRole && neighborRole !== role) || (occupied && !neighborRole) ? 'unclear' : role});
      }
    }
    return evidence ? {...row, precedingAccounts:evidence} : row;
  });
}

// 所属方可以独立占一格、占上一行或占分组列表头。只给待判定的字段补上上下文，原件值和坐标保持原样。
export function scopeStatementAccountFields(table) {
  const scopeRows = rows => {
    let previous, scopes = [];
    return reverseAccountFields(rows.map(row => {
      const here = row.location;
      const adjacent = adjacentRows(previous, here);
      previous = here;
      if (!adjacent) scopes = [];
      const texts = row.cells.map(accountText), groups = texts.map(sectionRole);
      if (groups.some(Boolean) && row.cells.every((value, i) => !String(value ?? '').trim() || groups[i])) {
        scopes = groups;
        return row;
      }
      const contextEnd = texts.some(text => (ownRole.test(text) && hasIdentifier.test(text)) ||
        /^(?:(?:交易|打印)?日期|交易明细|对账单|结单|期间|附注|参考编号|(?:金额|货币)?单位|币种|date|period|currency|notes?|(?:bank|account)\s+statement)(?=$|[\s:=(])/iu.test(text));
      if (contextEnd && scopes.filter(Boolean).length < 2) scopes = [];
      let across, above, labels;
      for (const [i, original] of row.cells.entries()) {
        if (scopes[i]) above = scopes[i];
        if (groups[i]) { across = groups[i]; continue; }
        const text = texts[i];
        if (!hasIdentifier.test(text)) continue;
        if (ownRole.test(text) || otherRole.test(text)) {
          if (across) across = ownRole.test(text) ? (otherRole.test(text) ? 'unclear' : 'own') : 'other';
          continue;
        }
        const role = across ?? above;
        if (!role || !original) continue;
        labels ??= [...row.cells];
        labels[i] = ({own: '本方', other: '对方', unclear: '归属未明'})[role] + ' ' + text;
      }
      if (contextEnd) scopes = [];
      return labels ? {...row, accountLabels: labels} : row;
    }));
  };
  return {...table, rows: scopeRows(table.rows), ...(table.metadata && {metadata: scopeRows(table.metadata)})};
}

// 只面向字段名；不在交易摘要里搜索一串数字当作本方号。陌生修饰、部分账号或相互矛盾的角色均待核。
export function statementAccountRole(value) {
  const label = accountText(value).replace(/\s*[:=]\s*$/u, '');
  if (!label || /[:=]|\d{3,}|[*●•×]{2,}/u.test(label)) return null;
  if (organizationName.test(label) || holderName.test(label)) return null;
  const remainder = label.replace(identifier, ' ');
  if (remainder === label) {
    if (/(?:卡|账|户口)/u.test(label) && /标识|识别|号码?|编码/u.test(label) && !/开户行(?:行号|编号)/u.test(label)) return 'unclear';
    return null;
  }
  if (!explicitNumber.test(label) && nonNumber.test(label)) return null;
  if (otherRole.test(label)) return ownRole.test(label) ? 'unclear' : 'other';
  if (partial.test(label)) return 'unclear';
  const words = remainder.replace(zhQualifiers, '').replace(enQualifiers, '').replace(fieldPunctuation, '');
  return words ? 'unclear' : 'own';
}

function possibleBoundary(text, i) {
  return i === 0 || /[\s|/()[\]，,;、]/u.test(text[i - 1]) ||
    (/[0-9*×●]/u.test(text[i - 1]) && /\p{L}/u.test(text[i])) ||
    /^(?:本方|我方|己方|对方|对手|开户|金额单位|币种)/u.test(text.slice(i));
}

// 两个冒号间既含上一字段的值，也可能含下一字段的名。仅在能辨认后一字段时截断前一值。
function nextHeading(text) {
  let uncertain;
  for (let i = Math.max(0, text.length - 128); i < text.length; i++) {
    if (!possibleBoundary(text, i)) continue;
    const suffix = text.slice(i).trim();
    const role = statementAccountRole(suffix);
    if (role === 'own' || role === 'other' || nonAccountField.test(suffix)) return i;
    if (role === 'unclear' && uncertain === undefined) uncertain = i;
  }
  return uncertain;
}

function unlabelledSeparator(text) {
  let candidate;
  // 允许“银行账号 001…”、“卡号为001…”和紧邻数字。优先采用完整字段名，例如 Account Number。
  for (let i = 1; i < Math.min(text.length, 128); i++) {
    if (!/[\s(=:#为是\d*●×]/u.test(text[i]) || /[\d*●×]/u.test(text[i - 1])) continue;
    const prefix = text.slice(0, i);
    if (/[(:=为是]\s*$/u.test(prefix)) continue;
    const role = statementAccountRole(prefix);
    if (role && (role !== 'unclear' || !candidate)) candidate = {at: i, role};
  }
  return candidate;
}

function looseDeclaration(text) {
  if (statementAccountRole(text) || nonAccountField.test(text) || holderName.test(text) || organizationName.test(text) ||
      (!explicitNumber.test(text) && nonNumber.test(text))) return;
  const reverse = /^([\d*x●•×#\s\u2010-]+?)\s*[(\[【]([^()[\]【】]+)[)\]】]$/iu.exec(text);
  if (reverse && numberLike.test(reverse[1])) {
    const role = statementAccountRole(reverse[2]);
    if (role) return {role, value:reverse[1].trim()};
  }
  const separator = unlabelledSeparator(text);
  if (!separator) return;
  const value = text.slice(separator.at).trim().replace(/^[为是#]\s*/u,'').replace(/^\(([^()]*)\)$/u,'$1');
  if (value) return {role: separator.role, value};
}

// 只传递可供核验的原文字段；完整性仍由 statementAccountDigest 在本机判断。分隔符不可截掉掩码或后半个账号。
export function statementAccountDeclarations(value) {
  const declarations = [];
  const parts = accountText(value).split(/[;|、,。]\s*(?=[\p{L}(【])/u);
  for (const part of parts) {
    const sections = part.split(/[:=]/u);
    if (sections.length === 1) {
      const field = looseDeclaration(part);
      if (field) declarations.push(field);
      else if (hasIdentifier.test(part) && explicitNumber.test(part) && /[\d*×●•]{4}/u.test(part) &&
          (!otherRole.test(part) || ownRole.test(part))) declarations.push({role:'unclear', value:''});
      continue;
    }
    let label = sections[0];
    if (/[\d*×●]/u.test(label)) {
      const cut = nextHeading(label);
      const prior = looseDeclaration(cut === undefined ? label : label.slice(0, cut));
      if (prior) declarations.push(prior);
      if (cut !== undefined) label = label.slice(cut);
    }
    for (let i = 1; i < sections.length; i++) {
      const section = sections[i];
      const cut = i + 1 < sections.length ? nextHeading(section) : undefined;
      let raw = (cut === undefined ? section : section.slice(0, cut).replace(/[\s|/;]+$/u, '')).trim();
      if (label.lastIndexOf('(') > label.lastIndexOf(')')) {
        const inner = label.slice(label.lastIndexOf('(') + 1);
        if (statementAccountRole(inner)) label = inner;
        raw = raw.replace(/\)$/u, '');
      }
      raw = raw.replace(/^\(([^()]*)\)$/u,'$1');
      const role = statementAccountRole(label);
      if (role && raw) declarations.push({role, value: raw});
      else if (raw) {
        const field = looseDeclaration(raw);
        if (field) declarations.push(field);
      }
      label = cut === undefined ? section : section.slice(cut);
    }
  }
  return declarations;
}
