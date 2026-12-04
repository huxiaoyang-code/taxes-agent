import { createHash } from 'node:crypto';
import { printedCells, readPlanError } from './source-read-plan.mjs';

// 按文本保留前导零。尾号、掩码和 Excel 转成数值的账号均不足以核实归属。
export function statementAccountDigest(value) {
  if (typeof value !== 'string') return null;
  const text = value.normalize('NFKC').trim();
  if (!/^\d+(?:[ \u2010-]+\d+)*$/.test(text)) return null;
  const digits = text.replace(/[ \u2010-]/g, '');
  if (digits.length < 8 || digits.length > 34) return null;
  return createHash('sha256').update(digits).digest('hex');
}

export function statementAccountMismatches(accounts, registeredDigest) {
  return accounts.filter(entry => entry.digest !== registeredDigest).map(entry => ({
    code:registeredDigest ? 'statement_bank_account_mismatch' : 'statement_bank_account_unverified',
    location:entry.location,
  }));
}

const traditional = {帳:'账',賬:'账',帐:'账',戶:'户',號:'号',碼:'码',銀:'银',開:'开',對:'对',轉:'转',匯:'汇',
  結:'结',單:'单',業:'业',個:'个',儲:'储',記:'记',貸:'贷',條:'条',顯:'显',隱:'隐',稱:'称',餘:'余',幣:'币',
  資:'资',關:'关',聯:'联',編:'编',別:'别',識:'识',與:'与',來:'来',實:'实',時:'时',為:'为',僅:'仅',後:'后',
  屬:'属',歸:'归',該:'该',這:'这',報:'报',額:'额',種:'种',貨:'货',細:'细',錄:'录',覽:'览',頁:'页',據:'据'};
const traditionalCharacters = new RegExp('[' + Object.keys(traditional).join('') + ']','gu');
function accountText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
    .replace(traditionalCharacters, c => traditional[c])
    .replace(/[’‘]/gu,"'")
    .replace(/(?<=\p{Script=Han})[\s\u200b]+(?=\p{Script=Han})/gu, '').trim();
}

// 先辨认所指的角色，再解释金融账户或银行卡这个实体。付款方和收款方都可能随每笔交易改变。
const otherRole = /(?:交易)?(?:对方|对手(?:方)?|往来方)|(?:收|付|汇|受)款(?:人|方|单位|客户)?|(?:转|汇)(?:入|出)|受益人|\b(?:counter[\s-]?part(?:y)?|other\s+party|payee|payer|beneficiary|recipient|receiver|remitter|sender|originator|ordering\s+customer|destination)\b|\b(?:from|to)\s+(?:bank\s+)?(?:account|acct|a\/c|card)\b/iu;
const ownRole = /本方|我方|己方|本人|本户|本单位|本公司|本企业|我司|本司|\b(?:our|own|your|my)\b/iu;
const namedCounterparty = /对方|对手(?:方)?|往来方|交易另一方|\b(?:counter[\s-]?part(?:y|ies)|other\s+part(?:y|ies))\b/iu;
const transactionParty = /(?:收|付|汇|受)款(?:人|方|单位|客户)|受益人|\b(?:payee|payer|beneficiary|recipient|receiver|remitter|sender|originator|ordering\s+customer)\b/iu;
const unknownParty = /归属未明|归属不明|待定方|第三方|关联(?:方|人|账户|账号)|相关方|经办人|代理(?:人|方)|委托方|\b(?:third[ -]party|related\s+(?:party|account)|intermediary|unidentified\s+party)\b/iu;
const statementOwner = /(?:结单|账单|报表|流水|清单|明细表|本表|本单)(?:的)?(?:所(?:属|对应)|归属|归于|绑定|涵盖的账户|持有人|账户持有人|开户人)|(?:结单|账单)(?:对应|归属)的|(?:归属|属于)(?:于)?(?:本次|本期|本|此|该)(?:结单|账单|表)|\b(?:statement(?:'s)?\s+(?:account\s+)?(?:holder|owner)(?:'s)?|(?:account|card)\s+(?:holder|owner)\s+of\s+(?:the|this)\s+statement|(?:belongs?|belonging|assigned|bound)\s+to\s+(?:the|this)\s+(?:bank\s+)?statement|(?:this|the)\s+(?:bank\s+)?statement\s+(?:(?:is\s+)?(?:issued\s+for|belongs\s+to|covers)|for))\b/iu;
const statementWide = /(?:本次|本期|本月|本|整张|整份|全|此|该)(?:表|单据|结单|月结单|对账单|账单|报表|流水|账户|金额|余额|发生额|收支)|表中(?:的)?(?:金额|余额|数值)|\b(?:this|entire|whole)\s+(?:bank\s+|account\s+)?statement\b/iu;
const partyConjunction = /(?:与|和|及|或|\/|\b(?:and|or|versus|vs\.?)\b)\s*(?:其)?(?:本方|我方|己方|对方|对手|本结单|结单持有人|往来方|交易对手|(?:收|付)款人|our\b|own\b|counterparty\b|payee\b|payer\b|(?:the |this )?statement\b)/iu;
const possessiveOther = /(?:本方|我方|本公司|本企业|本单位)的(?:交易)?(?:对方|对手|(?:收|付)款人)|\b(?:our|your|my)\s+(?:counterparty|payee|payer|beneficiary)(?:'s)?\b/iu;
const financeField = /账号|账户|卡号|银行卡|户口|户名|户别|名称|姓名|开户|币种|币别|货币|单位|金额|余[额款]|发生额|数值|\b(?:account|acct|card|bank|name|currency|ccy|units?|amounts?|balances?|figures?|values?|iban)\b/iu;

// “结单所属收款账户”明确指结单对象。“结单的对手方”和单笔收付款人指交易一方，不能据此认领整份结单。
function singleSubject(text) {
  const mine = ownRole.test(text), bound = statementOwner.test(text), counterparty = namedCounterparty.test(text);
  const side = transactionParty.test(text) || (hasIdentifier.test(text) && otherRole.test(text));
  const document = statementWide.test(text);
  if (unknownParty.test(text) || (partyConjunction.test(text) && (mine || bound || document) && (counterparty || side))) return 'unclear';
  if (possessiveOther.test(text)) return 'other';
  if (counterparty) return mine ? 'unclear' : 'other';
  if (mine || bound) return 'own';
  if (tableTitle(text)) return 'own';
  if (document && side && !transactionParty.test(text)) return 'unclear';
  if (side) return 'other';
  if (document) return 'own';
}

// A/C 是一个字段名。其他斜杠分隔的完整字段逐个判定，同义译名取共同主体，出现相反或未知主体时不能据此核账。
function slashAccountFields(text) {
  if (!text.includes('/')) return;
  const fields = text.replace(/\ba\s*\/\s*c\b/giu, 'acct').split('/').map(name => name.trim());
  if (fields.length > 1 && fields.some(name => hasIdentifier.test(name))) return fields;
}
function sharedAccountRole(fields) {
  const roles = fields.map(singleAccountRole);
  if (roles.every(role => !role)) return null;
  return roles[0] && roles.every(role => role === roles[0]) ? roles[0] : 'unclear';
}
function declaredSubject(text) {
  const fields = slashAccountFields(text);
  if (fields) {
    const role = sharedAccountRole(fields);
    // 同一类标识的别名“账号/卡号”自身没有指定本方，仍可由上方的对手资料分组限定。
    if (role === 'unclear' || fields.some(name => singleSubject(name))) return role;
  }
  return singleSubject(text);
}
// 账户本身及其账号、卡号、户口号码是同类标识。客户号、税号、开户行行号不是银行账号。
const identifier = /(?:账户?|(?:银行)?卡(?:片)?|户口|存折)(?:\s*[/或及(]\s*(?:账户?|卡|折)\s*\)?)?(?:号码?|编号)|账户(?:标识号?)?|银行卡|户口|开户号码?|(?<!客)户号|\b(?:accounts?|accts?\.?|a\s*\/\s*c|cards?)(?:\s*(?:number|num\.?|no\.?|identifier|id|#))?(?=\b|[^a-z]|$)|\b(?:iban|pan)\b/giu;
const hasIdentifier = new RegExp(identifier.source, 'iu');
const explicitNumber = /账号|账户(?:号码?|编号)|卡(?:片)?(?:号码?|编号)|户号|户口号|\b(?:number|no\.?|identifier|iban|pan)\b|#/iu;
const nonNumber = /(?:账户|银行卡|户口)(?:名称|类型|性质|状态|用途|余额|币种|类别|别名|开户日期|交易|流水|明细|摘要|清单|列表|概览|一览|(?:基本|详细|相关)?(?:信息|资料|说明))|(?:交易明细|交易流水|对账单)|\b(?:account|card)\s+(?:name|type|status|balance|currency|nickname|activity|statement|history|details|summary|transactions?|information|overview|service)\b/iu;
const holderName = /^(?:(?:银行)?账户(?:持有|所有)人(?:姓名|名称)?|(?:(?:bank\s+)?account|card)\s*holder(?:'s)?(?:\s+name)?)$/iu;
const organizationName = /(?:公司|集团|支行|分行|\b(?:inc\.?|corp\.?|ltd\.?|limited|llc))$/iu;
// “人民币账户”“活期存款账户”可单独作类别标题。只有相邻值确为号码时，它们才承担账号标签的作用。
const accountClass = /^(?:(?:人民币(?:元)?|本外币|本币|外币|外汇|美元|港币|澳门币|欧元|英镑|日元|[\p{Script=Han}]{1,6}元|活期|定期|结算|储蓄|存款|基本|一般|专用|临时|往来|现金|资本金|本金)+账户|(?:(?:cny|rmb|usd|eur|hkd|jpy|gbp|foreign currency|local currency|savings|current|deposit|settlement|capital|principal|checking)\s+)+(?:bank\s+)?account)$/iu;
const isAccountClass = name => accountClass.test(name) && !ownRole.test(name) && !namedCounterparty.test(name);
const partial = /掩码|遮(?:挡|盖)|隐藏|脱敏|尾号|末(?:尾|位)|后\s*[0-9零一二三四五六七八九十]+\s*位|部分|截断|\b(?:masked|last\s*[\d\w]+|ending|partial|truncated|suffix)\b/iu;
const zhQualifiers = /本方|我方|己方|本单位|本公司|本企业|本户|本人|本司|我司|本|客户|户主|持卡人|开户人|开户|银行|结算|存款|储蓄|信用|借记|贷记|结单|账单|原始|原本|完整|全量|原|该|个人|企业|单位|公司|人民币|对公|对私|活期|定期|主/gu;
const enQualifiers = /\b(?:own|our|your|my|customer(?:'s)?|client(?:'s)?|holder(?:'s)?|cardholder(?:'s)?|bank|banking|settlement|statement|deposit|savings|current|checking|credit|debit|full|original|primary|corporate|company|main|number|num|no|identifier|the|of)\b/giu;
const nonAccountField = /^(?:(?:金额|货币|计量|记账|交易|结算)?(?:单位|币种|币别)|币种代码|币别|户名|开户(?:行|日期)|银行名称|账户名称|日期|期间|(?:transaction\s+)?currency(?:\s+code)?|ccy|(?:amount\s+)?units?|account\s+name|bank\s+name)$/iu;
const fieldPunctuation = /[\s./_#()[\]【】〔〕“”"'’:：=、|&-]/gu;
const otherSection = new RegExp('^(?:' + otherRole.source + ')$', 'iu');
const ownSection = /^(?:本方|我方|己方|本户|本单位|本企业|本公司|客户|户主|本人|own|our|customer|client|account\s+holder)$/iu;
function sectionRole(value) {
  const text = value.replace(/[:=]$/u, '').trim();
  const parts = text.split(/\s+\/\s+|[()[\]【】]/u).map(v => v.trim()).filter(Boolean);
  const roles = new Set();
  for (const part of parts) {
    const name = part.replace(/(?:的)?(?:银行|开户|账户)?(?:基本|详细)?(?:信息|资料|详情|栏目)$|\s+(?:(?:bank|account)\s+)?(?:information|details|info)$/iu, '').trim();
    if (otherSection.test(name)) roles.add('other');
    else if (ownSection.test(name)) roles.add('own');
    else if (unknownParty.test(name) && !financeField.test(name)) roles.add('unclear');
    else if (name !== part || /(?:结单|账单|statement)/iu.test(name) && (otherRole.test(name) || ownRole.test(name) || statementOwner.test(name))) {
      const relation = declaredSubject(name);
      if (!relation || /账号|账户|卡号|币种|余额|金额|货币|银行|\b(?:account|currency|amount|balance)\b/iu.test(name)) return;
      roles.add(relation);
    } else return;
  }
  if (roles.size) return roles.size === 1 ? [...roles][0] : 'unclear';
}

function adjacentRows(first, second) {
  return first && second && ((first.row !== undefined && first.sheet === second.sheet && second.row === first.row + 1) ||
    (first.line !== undefined && first.page === second.page && second.line === first.line + 1));
}

const numberLike = /^[\d*x●•×#\s\u2010-]{4,}$/iu;
// Excel 只在合并区左上格保存原值。按列索引互不重叠的区间，不填充空行，也不复制编号。
function worksheetAccountCells(rows) {
  const byRow = new Map(rows.map(row => [row.location.row,row]));
  const width = rows.reduce((max,row) => Math.max(max,row.cells.length,
    ...Object.keys({...row.mergedColumnEnds,...row.mergedRowEnds}).map(key => Number(key)+1)),0);
  const spans = Array.from({length:width}, () => []);
  for (const row of rows) {
    for (const key of Object.keys({...row.mergedColumnEnds, ...row.mergedRowEnds})) {
      const column = Number(key);
      const span = {row,column,bottom:row.mergedRowEnds?.[key] ?? row.location.row};
      const right = Math.min(row.mergedColumnEnds?.[key] ?? column,width-1);
      for (let x = column; x <= right; x++) spans[x].push(span);
    }
  }
  function at(y, x) {
    const row = byRow.get(y);
    if (row?.cells[x]) return {row,column:x};
    const column = spans[x];
    if (!column?.length) return;
    let low = 0, high = column.length;
    while (low < high) {
      const mid = Math.floor((low+high)/2);
      if (column[mid].bottom < y) low = mid+1;
      else high = mid;
    }
    const span = column[low];
    if (span && span.row.location.row <= y) return span;
  }
  return {at,width,lastRow:rows.at(-1).location.row};
}

function mergedAccountFields(rows, headers, isFieldHeading, emptyMergedRows) {
  if (!emptyMergedRows?.length && !rows.some(row => row.mergedColumnEnds || row.mergedRowEnds)) return rows;
  const grid = worksheetAccountCells(emptyMergedRows?.length
    ? [...rows,...emptyMergedRows].sort((a,b) => a.location.row-b.location.row) : rows);
  const headingRows = new Set([...headers].map(index => rows[index].location.row));
  const merged = cell => cell && (cell.row.mergedColumnEnds?.[cell.column] !== undefined || cell.row.mergedRowEnds?.[cell.column] !== undefined);
  const fieldHeading = text => isFieldHeading(text.split(/[:=]/u,1)[0]) ||
    /^(?:\p{Script=Han}{1,16}(?:编号|代码|序号|单号|证号|识别码)|(?:source|customer|reference) (?:id|code|number))$/iu.test(text);
  // 只沿紧贴标签的边查找。下一字段的标题、交易表头都终止这条边；带入的是实际原值所在的行和列。
  function edge(y, x, end, down) {
    const cells = [];
    for (let i = down ? y : x; i <= end; i++) {
      const atRow = down ? i : y;
      if (headingRows.has(atRow)) break;
      const cell = grid.at(atRow, down ? x : i);
      if (!cell) continue;
      const previous = cells.at(-1);
      if (previous?.row === cell.row && previous.column === cell.column) continue;
      const text = accountText(cell.row.cells[cell.column]);
      if (headingRows.has(cell.row.location.row) || cell.row.accountHeaderAnchors?.has(cell.column) || fieldHeading(text) ||
        sectionRole(text) || tableTitle(text) || statementAccountDeclarations(text).length) break;
      cells.push(cell);
    }
    return cells;
  }
  // 一个原值可能同时挨着两个标签。先记录哪些字段紧邻同一个格，再判定归属。
  const byCell = new Map();
  const fields = rows.map((row,index) => {
    const found = [];
    if (headers.has(index)) return found;
    for (const [column,original] of (row.accountLabels ?? row.cells).entries()) {
      if (row.accountHeaderAnchors?.has(column)) continue;
      const label = accountText(original).replace(/:$/u,'').trim();
      if (!/\p{L}/u.test(label) || /[:=]/u.test(label)) continue;
      const accountClass = isAccountClass(label);
      const role = accountClass ? row.fieldRoles?.[column] ?? 'own' : statementAccountRole(label);
      if (!role && !fieldHeading(label)) continue;
      const top = row.location.row, right = row.mergedColumnEnds?.[column] ?? column;
      const bottom = row.mergedRowEnds?.[column] ?? top;
      const maxY = Math.min(bottom,grid.lastRow), maxX = Math.min(right,grid.width-1);
      const field = {column,role,accountClass,hasMerge:merged({row,column}),links:[],axes:new Set()};
      function link(cells, axis, reverse = false) {
        for (const cell of cells) {
          const source = cell.row, x = cell.column;
          const text = accountText(source.cells[x]), printed = Boolean(text), identifier = numberLike.test(text);
          if (reverse && !identifier) continue;
          // 空白只有在原件明确画出相邻合并值栏时才可用来辨认排版方向，不作为账号证据。
          const aligned = axis === 'row'
            ? source.location.row === top && (source.mergedRowEnds?.[x] ?? source.location.row) === bottom
            : x === column && (source.mergedColumnEnds?.[x] ?? x) === right;
          if (!printed && !(merged(cell) && aligned)) continue;
          const key = source.location.row + '/' + x;
          const claim = {field,cell,axis,printed,identifier,reverse};
          const claims = byCell.get(key) ?? [];
          claims.push(claim);
          byCell.set(key,claims);
          field.links.push(claim);
          if (merged(cell)) field.hasMerge = true;
        }
      }
      link(edge(top,right+1,maxY,true),'row');
      link(edge(bottom+1,column,maxX,false),'column');
      if (role && !field.links.some(c => c.identifier || !c.printed)) {
        link(edge(top,column-1,maxY,true),'row',true);
        link(edge(top-1,column,maxX,false),'column',true);
      }
      found.push(field);
    }
    return found;
  });

  // 独立的编号格或明确空栏可以证明排版方向。账号是否完整另行核验；每个独立声明的原值都保留。
  for (const claims of byCell.values()) {
    if (claims.length !== 1) continue;
    const [claim] = claims;
    if (!claim.reverse && (claim.identifier || !claim.printed || !claim.field.role)) claim.field.axes.add(claim.axis);
  }
  for (const claims of byCell.values()) {
    const preferred = claims.filter(claim => !claim.field.axes.size || claim.field.axes.has(claim.axis));
    const owners = preferred.length ? preferred : claims;
    const ambiguous = owners.some(claim => claim.field.role !== owners[0].field.role);
    if (claims.length > 1) for (const claim of claims) claim.field.resolveMerged = true;
    for (const owner of owners) {
      owner.accepted = true;
      owner.ambiguous = ambiguous;
    }
  }
  return rows.map((row,index) => {
    let neighbors, labels = row.accountLabels;
    for (const field of fields[index]) {
      if (!field.role || (!field.hasMerge && !field.resolveMerged)) continue;
      const values = [];
      for (const link of field.links) {
        if (!link.printed || !link.accepted) continue;
        const {row:source,column:x} = link.cell;
        values.push({value:source.cells[x], numeric:source.numericColumns?.includes(x), location:source.location,
          role:link.ambiguous ? 'unclear' : source.fieldRoles?.[x]});
      }
      (neighbors ??= [])[field.column] = values;
      if (field.accountClass && values.some(v => numberLike.test(accountText(v.value)))) {
        if (labels === row.accountLabels) labels = [...(labels ?? row.cells)];
        labels[field.column] = sectionPrefixes[field.role] + '账号';
      }
    }
    return neighbors ? {...row, mergedAccountNeighbors:neighbors, ...(labels && {accountLabels:labels})} : row;
  });
}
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
      if (!role || row.accountHeaderAnchors?.has(i) || row.mergedAccountNeighbors?.[i] ||
        numberLike.test(accountText(row.cells[i+1])) || numberLike.test(accountText(next?.cells[i]))) continue;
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

// 优先按原件合并边界。没有边界的末组只能确定标记列；核心表头旁的另一笔金额或币种不能猜归属。
const ledgerField = /账号|账户|卡号|币别|货币|币种|单位|余额|金额|收入|支出|借方|贷方|发生额|\b(?:accounts?|cards?|currency|ccy|units?|amounts?|balances?|debits?|credits?|deposits?|withdrawals?)\b/iu;
function groupAt(groups, column, block, text) {
  let current;
  for (const group of groups) {
    if (group.at > column) break;
    current = group;
  }
  if (!current) return;
  if (current.at === column) return current.role;
  if (current.end !== undefined) return column <= current.end ? current.role : undefined;
  if (block && (groups.length > 1 || current.at === 0) || column < groups.at(-1).at) return current.role;
  if (!block && current.role !== 'own' && ledgerField.test(text)) return 'unclear';
}

const declarationSeparator = /[;|\n。]|[,，](?!\d{3}\b)|\s+\/\s+(?=本方|对方|对手|本表|本结单|this\s+statement|our\s+|counterparty)/iu;
function cellSubject(text) {
  const assignments = text.split(/[:=]/u);
  if (assignments.length <= 2) {
    const fields = slashAccountFields(assignments[0]);
    if (fields) {
      const role = sharedAccountRole(fields);
      if (role === 'unclear' || fields.some(name => singleSubject(name))) return {role};
    }
  }
  const enclosed = /^([^()[\]【〔]+)[(\[【〔]([^()[\]【〔]*)/u.exec(text);
  if (enclosed) {
    const outer = tableTitle(enclosed[1]) ? 'own' : declaredSubject(enclosed[1].split(/[:=]/u,1)[0]);
    const inner = declaredSubject(enclosed[2].split(/[:=]/u,1)[0]);
    if (outer && inner && outer !== inner) {
      // 标题“人民币元…对账单（对手币种：USD）”仍保留两项原文。单一标签翻译自相矛盾时则不能认定归属。
      return tableTitle(enclosed[1]) || /[:=]/u.test(enclosed[2]) ? {mixed:true} : {role:'unclear'};
    }
  }
  const subjects = new Set();
  for (const part of text.split(declarationSeparator).map(s => s.trim()).filter(Boolean)) {
    // 两对键值共用一格时由逐项声明解析器判断，不能把整格裁为对手字段。
    const sections = part.split(/[:=]/u);
    if (sections.length > 2) return {mixed:true};
    const label = sections[0];
    const role = sections.length > 1 || financeField.test(label) || statementWide.test(label) ? declaredSubject(label) : undefined;
    subjects.add(role);
  }
  return subjects.size > 1 ? {mixed:true} : {role:subjects.values().next().value};
}

const defaultHeader = cells => cells.some(cell => /^(?:(?:交易|入账|记账)?(?:日期|时间)|(?:transaction |posting )?date)$/iu.test(accountText(cell))) &&
  cells.some(cell => /^(?:收入|支出|收款金额|付款金额|金额|交易金额|发生额|存入|支取|(?:transaction )?amount|deposits?|withdrawals?|inflow|outflow)(?:金额|发生额|[(（].*)?$/iu.test(accountText(cell)));

function tableTitle(text) {
  const heading = text.split(/[([【〔]/u,1)[0].trim();
  if (/[:=]/u.test(heading) || statementOwner.test(heading) || namedCounterparty.test(heading) || transactionParty.test(heading)) return false;
  return /(?:交易|收支|银行|账户).{0,16}(?:明细|流水|清单|记录)|(?:账单|结单|对账单)(?:$|\s)|\b(?:bank|account) statement\b|\btransaction (?:details?|history|statement)\b/iu.test(heading);
}

const sectionPrefixes = {own:'本方', other:'对方', unclear:'归属未明'};

function accountHeaderColumns(row, grid, first, previousHeaderRow) {
  const last = row.mergedColumnEnds?.[first] ?? first;
  const role = statementAccountRole((row.accountLabels ?? row.cells)[first]);
  if (!role) return [];
  const ordinary = [{first,last,role}];
  if (role === 'unclear' || declaredSubject(accountText(row.cells[first]))) return ordinary;
  // 只取紧贴该通用账号上边缘的分组。其他列的户名或单位不能改变本列的主体。
  const ranges = [];
  let position = first;
  for (let x = first; x <= last && x < grid.width; x++) {
    const parent = grid.at(row.location.row-1,x);
    if (!parent || parent.row.location.sheet !== row.location.sheet || parent.row.location.row <= previousHeaderRow) continue;
    const subject = sectionRole(accountText(parent.row.cells[parent.column]));
    if (!subject) continue;
    if (position < x) ranges.push({first:position,last:x-1,role:'unclear'});
    const end = Math.min(parent.row.mergedColumnEnds?.[parent.column] ?? x,last);
    ranges.push({first:x,last:end,role:subject});
    position = end+1;
    x = end;
  }
  if (!ranges.length) return ordinary;
  if (position <= last) ranges.push({first:position,last,role:'unclear'});
  return ranges;
}

// 纵跨交易表头的账号主格约束原列上的每笔明细。每道实际覆盖的交易表头独立取得列范围。
function transactionAccountHeaders(rows, headers, isHeader) {
  if (!headers.size || !rows.some(row => row.mergedRowEnds)) return rows;
  const result = [...rows], anchors = new Map();
  const grid = worksheetAccountCells(rows);
  let active = [], lastHeader = -1;
  for (const [i,row] of rows.entries()) {
    const previous = rows[i-1];
    if (!row.location.sheet || previous?.location.sheet !== row.location.sheet) {
      active = [];
      lastHeader = i-1;
    }
    if (!row.location.row) continue;
    active = active.filter(span => span.bottom >= row.location.row);
    for (const [key,bottom] of Object.entries(row.mergedRowEnds ?? {})) {
      const first = Number(key);
      const boundary = rows[lastHeader]?.location;
      const columns = accountHeaderColumns(row,grid,first,boundary?.sheet === row.location.sheet ? boundary.row : 0);
      if (columns.length) active.push({start:i,first,bottom,columns});
    }
    if (!headers.has(i)) continue;
    const layout = active.length && isHeader(row.cells,row,i);
    if (layout && !layout.problem) {
      let bandStart = i;
      for (const span of active) {
        const marked = anchors.get(span.start) ?? new Set();
        if (!marked.has(span.first)) bandStart = Math.min(bandStart,Math.max(span.start,lastHeader+1));
        marked.add(span.first);
        anchors.set(span.start,marked);
      }
      for (let n = bandStart; n < i; n++) result[n] = {...result[n],accountHeaderFor:i};
      result[i] = {...result[i],accountHeaderRanges:active.flatMap(span => span.columns)};
    }
    lastHeader = i;
  }
  for (const [i,columns] of anchors) result[i] = {...result[i],accountHeaderAnchors:columns};
  return result;
}

// 整行的标签和值必须一一对应。方向由原件所有栏位共同证明；一个账号相符不足以选方向。
function pairedMetadata(rows, headers, isFieldHeading, requested) {
  const proposals = new Map(), accepted = new Set();
  const firstHeader = headers.size ? headers.values().next().value : rows.length;
  const labelAt = (row,i) => statementAccountRole((row.accountLabels ?? row.cells)[i]) ||
    (isFieldHeading(row.cells[i]) ? 'field' : null);
  let verticalThrough = 0;
  for (let index = 0; index < firstHeader; index++) {
    const row = rows[index], columns = printedCells(row);
    for (const last of Object.values(row.mergedRowEnds ?? {})) verticalThrough = Math.max(verticalThrough,last);
    if (row.location.row !== undefined && row.location.row <= verticalThrough) continue;
    if (!columns.length || columns.length % 2 || row.carriedHeader) continue;
    for (const order of ['label-value','value-label']) {
      const values = new Map(), neighbors = {};
      for (let i=0; i<columns.length; i+=2) {
        const left = columns[i], right = columns[i+1];
        const [label,value] = order === 'label-value' ? [left,right] : [right,left];
        const role = labelAt(row,label), raw = row.cells[value];
        if (!role || role === 'unclear' || labelAt(row,value) || statementAccountDeclarations(raw).length ||
            (row.mergedColumnEnds?.[left] ?? left)+1 !== right) break;
        values.set(value,label);
        if (role === 'field') continue;
        neighbors[label] = [{value:raw, numeric:row.numericColumns?.includes(value), location:row.location, role}];
      }
      if (values.size * 2 === columns.length && Object.keys(neighbors).length)
        proposals.set(index,{order,values,neighbors});
    }
  }
  // 上下紧邻的号码也须有可核对的所属字段；竖排资料不能靠选一个水平空格变成缺项。
  const result = rows.map((row,index) => {
    const proposal = proposals.get(index);
    if (!proposal) return row;
    for (const neighbor of [index-1,index+1]) {
      const other = rows[neighbor];
      if (!other || !adjacentRows(neighbor < index ? other.location : row.location, neighbor < index ? row.location : other.location)) continue;
      for (const key of Object.keys(proposal.neighbors)) {
        const column = Number(key), last = row.mergedColumnEnds?.[key] ?? column;
        for (const at of printedCells(other)) {
          if (at > last || (other.mergedColumnEnds?.[at] ?? at) < column || !numberLike.test(accountText(other.cells[at]))) continue;
          if (!proposals.get(neighbor)?.values.has(at)) return row;
        }
      }
    }
    const number = row.location.row ?? row.location.line;
    const order = requested?.get(number);
    if (order && order !== proposal.order) throw readPlanError('source_read_plan_field_conflict');
    if (order) accepted.add(number);
    return {...row, mergedAccountNeighbors:{...row.mergedAccountNeighbors,...proposal.neighbors}};
  });
  if (requested && accepted.size !== requested.size) throw readPlanError('source_read_plan_pair_unproved');
  return result;
}

function scopeRows(rows, isHeader, isFieldHeading, emptyMergedRows, pairOrders) {
  let previous, groups = [], groupsAt = -2, below = [], transactionRoles;
  const vertical = new Map();
  const headers = new Set();
  const scoped = rows.map((row, index) => {
    const adjacent = adjacentRows(previous, row.location);
    if (!adjacent) {
      below = [];
      // Excel 在资料组中可以留空行。单元格相邻关系停止，组仍由实际标题、资料组、交易表头或分页终止。
      const sameTable = previous && previous.sheet === row.location.sheet && previous.page === row.location.page &&
        !previous.section && !row.location.section;
      if (!sameTable || row.location.row === undefined) {
        groups = [];
        vertical.clear();
      }
      if (!sameTable) transactionRoles = undefined;
    }
    previous = row.location;
    const texts = row.cells.map(accountText), filled = texts.filter(Boolean);
    const sections = texts.map(sectionRole);
    const sectionRow = filled.length && texts.every((text,i) => !text || sections[i]);
    const header = !sectionRow && isHeader(row.cells, row, index);
    for (const [at,group] of vertical) if (group.lastRow < row.location.row) vertical.delete(at);
    if (header) vertical.clear();
    // 摘要可能恰好为“付款人”或“对手方”。交易值不得改变同一行其他列从表头取得的角色。
    if (transactionRoles && !header && filled.some(text => /^(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}|\d{8}$)/u.test(text))) {
      below = [];
      return transactionRoles.length ? {...row,fieldRoles:transactionRoles} : row;
    }
    const fieldSubjects = texts.map(cellSubject);
    const documentRow = filled.length <= 2 && filled.some(tableTitle);
    const newOwner = !header && fieldSubjects.some((subject,i) => subject.role === 'own' &&
      (statementOwner.test(texts[i]) || statementWide.test(texts[i]) || ownRole.test(texts[i])));
    if (documentRow) vertical.clear();
    if (!header) for (const [column,lastRow] of Object.entries(row.mergedRowEnds ?? {})) {
      const at = Number(column);
      if (sections[at]) vertical.set(at,{role:sections[at],lastRow});
    }
    if (sectionRow) {
      const headings = sections.flatMap((role,at) => role && !row.mergedRowEnds?.[at] ? [{role,at,end:row.mergedColumnEnds?.[at]}] : []);
      groups = headings.length ? headings : groups.filter(group => group.end !== undefined);
      groupsAt = headings.length ? index : -2;
      below = [];
      transactionRoles = undefined;
    } else if (documentRow || newOwner && (groups.length <= 1 || filled.length === 1)) {
      groups = [];
      below = [];
      if (documentRow) transactionRoles = undefined;
    }

    // A 栏单独的“对手资料”指随后一块资料；交易表头终止该块。紧贴表头的稀疏列或并列组才传给交易列。
    if (header && (!adjacent || index !== groupsAt+1 || groups.length === 1 && groups[0].at === 0 && groups[0].end === undefined)) groups = [];
    const roles = [], nextBelow = [];
    const columnBoundaries = vertical.size && new Set(groups.flatMap(({at,end}) => end === undefined ? [at] : [at,end+1]));
    let across, nextValue, labels;
    for (const [i,text] of texts.entries()) {
      // 纵向或矩形主格是旁边资料的行标题。只沿仍覆盖的行使用角色，遇下一资料组的真边界立即切换。
      if (columnBoundaries && columnBoundaries.has(i)) across = undefined;
      const rowSection = sections[i] ?? vertical.get(i)?.role;
      if (rowSection) across = rowSection;
      if (!text) { nextValue = undefined; continue; }
      const direct = fieldSubjects[i];
      if (!rowSection && across && direct.role) across = direct.role;
      const inherited = header ? groupAt(groups,i,false,text) :
        (across ?? nextValue ?? below[i] ?? groupAt(groups,i,true,text) ?? transactionRoles?.[i]);
      const role = direct.mixed ? undefined : (sections[i] ?? direct.role ?? inherited);
      nextValue = undefined;
      if (role) roles[i] = role;
      if (isAccountClass(text.replace(/:$/u,''))) {
        const lower = adjacentRows(row.location,rows[index+1]?.location) ? rows[index+1].cells[i] : undefined;
        if (numberLike.test(texts[i+1] ?? '') || numberLike.test(accountText(lower))) {
          labels ??= [...row.cells];
          labels[i] = sectionPrefixes[role ?? 'own'] + '账号';
        }
        continue;
      }
      if (!role || direct.mixed || sectionRow) continue;
      if (direct.role && !/[:=\d]/u.test(text) && financeField.test(text) && !sections[i]) {
        if (texts[i+1] && !financeField.test(texts[i+1]) && !sections[i+1]) nextValue = role;
        else nextBelow[i] = role;
      }
      if (hasIdentifier.test(text) && !direct.role && !sections[i] && !organizationName.test(text) && !holderName.test(text)) {
        labels ??= [...row.cells];
        const aliasFields = slashAccountFields(text);
        labels[i] = (aliasFields ?? [text]).map(name => sectionPrefixes[role] + ' ' + name).join(' / ');
      }
    }
    below = nextBelow;
    if (header) {
      headers.add(index);
      groups = [];
      below = [];
      transactionRoles = roles;
    }
    return roles.length || labels ? {...row, ...(roles.length && {fieldRoles:roles}), ...(labels && {accountLabels:labels})} : row;
  });
  const headed = transactionAccountHeaders(scoped,headers,isHeader);
  const linked = mergedAccountFields(headed, headers, isFieldHeading, emptyMergedRows);
  return reverseAccountFields(pairedMetadata(linked,headers,isFieldHeading,pairOrders));
}

// 页眉页脚、工作表和 PDF 各页分别判定。角色数组和原单元格同下标；空位沿用整张结单的判断。
export function scopeStatementAccountFields(table, isTransactionHeader = defaultHeader, isFieldHeading = statementAccountRole, pairOrders) {
  return {...table, rows:scopeRows(table.rows,isTransactionHeader,isFieldHeading,table.emptyMergedRows,pairOrders),
    ...(table.metadata && {metadata:scopeRows(table.metadata,() => false,isFieldHeading)})};
}

// 只面向字段名；不在交易摘要里搜索一串数字当作本方号。陌生修饰、部分账号或相互矛盾的角色均待核。
export function statementAccountRole(value) {
  const label = accountText(value).replace(/\s*[:=]\s*$/u, '');
  if (!label || /[:=]|\d{3,}|[*●•×]{2,}/u.test(label)) return null;
  const fields = slashAccountFields(label);
  return fields ? sharedAccountRole(fields) : singleAccountRole(label);
}

function singleAccountRole(label) {
  if (!label) return null;
  if (organizationName.test(label) || holderName.test(label) || isAccountClass(label)) return null;
  const remainder = label.replace(identifier, ' ');
  if (remainder === label) {
    if (/(?:卡|账|户口)/u.test(label) && /标识|识别|号码?|编码/u.test(label) && !/开户行(?:行号|编号)/u.test(label)) return 'unclear';
    return null;
  }
  if (!explicitNumber.test(label) && nonNumber.test(label)) return null;
  const subject = singleSubject(label);
  if (subject === 'other' || subject === 'unclear') return subject;
  if (partial.test(label)) return 'unclear';
  if (statementOwner.test(label)) return 'own';
  const qualified = subject === 'own' ? remainder.replace(/(?:收|付|汇|受)款(?:人|方)?|(?:转|汇)(?:入|出)|\b(?:receiving|payment|recipient|payee|payer)\b/giu, '') : remainder;
  const words = qualified.replace(zhQualifiers, '').replace(enQualifiers, '').replace(fieldPunctuation, '');
  return words ? 'unclear' : 'own';
}

function possibleBoundary(text, i) {
  return i === 0 || /[\s|/()[\]，,;、]/u.test(text[i - 1]) ||
    (/[0-9*×●]/u.test(text[i - 1]) && /\p{L}/u.test(text[i])) ||
    /^(?:本方|我方|己方|对方|对手|本次结单|本结单|本表|开户|金额单位|币种)/u.test(text.slice(i));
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
  const typed = /^(.{1,48}?)(?:[\s为是]+)?([\d*x●•×#\s\u2010-]{4,})$/iu.exec(text);
  if (typed && isAccountClass(typed[1].trim())) return {role:'own',value:typed[2].trim()};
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
          declaredSubject(part) !== 'other') declarations.push({role:'unclear', value:''});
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
      const role = statementAccountRole(label) ?? (isAccountClass(label.trim()) && numberLike.test(raw) ? 'own' : null);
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
