// 把操作者选定的本机原件转换为银行组件已有的逐行输入。原文件的字节摘要和位置另外保留。
import { createHash } from 'node:crypto';
import { openSync, closeSync, fstatSync, readSync } from 'node:fs';
import { extname } from 'node:path';
import { BANK_CSV_LIMITS, formatCents, normalizeBankRow, normalizeMapping, parseBankCsv, readCsvRecords, parseDateByFormat,
  statementColumnKind, statementColumnLabels as labels } from './bank-import.mjs';
import { describeReadLayout, hasUnsupportedMoneyUnit, readPlanColumns, readPlanError, readPlanRow, validateReadPlan } from './source-read-plan.mjs';
import { scopeStatementAccountFields, statementAccountDeclarations, statementAccountDigest, statementAccountRole } from './bank-statement-account.mjs';
import { isStatementUnitLabel, statementConversionUnit, statementDeclarationText as unitText, statementScaleNote, statementTitleUnit,
  statementUnitCells, statementUnitContextText } from './bank-statement-units.mjs';

const excelTypes = new Set(['.xlsx', '.xls']);
const visualTypes = new Set(['.pdf', '.png', '.jpg', '.jpeg']);
const maxOriginalBytes = 24 * 1024 * 1024;

export function statementError(code, message, details) {
  return Object.assign(new Error(message), { code, details });
}

export function readStatementBytes(path) {
  const extension = extname(path).toLowerCase();
  if (!excelTypes.has(extension) && !visualTypes.has(extension) && extension !== '.csv') {
    throw statementError('statement_format_unsupported', '请选择 PDF、Excel、CSV、PNG 或 JPEG 银行流水原件。');
  }
  let fd;
  try {
    fd = openSync(path, 'r');
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > maxOriginalBytes) {
      throw statementError('statement_file_size_invalid', '原件必须是非空普通文件，最大 24 MiB。');
    }
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) throw statementError('statement_file_changed', '读取期间原件改变，请重新预检。');
      offset += count;
    }
    if (fstatSync(fd).size !== bytes.length) throw statementError('statement_file_changed', '读取期间原件改变，请重新预检。');
    return { bytes, extension, sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EISDIR'].includes(error.code)) {
      throw statementError('statement_file_unavailable', '原件不存在或无法打开，请核对所选文件。');
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const monetaryFields = ['debit','credit','amount','signed','balance'];
const directions = { inflow: ['收','收入','收款','入','入账','转入','存入','inflow','in','deposit'], outflow: ['付','支出','付款','出','出账','转出','支取','outflow','out','withdrawal'] };

function layoutFor(cells, manual) {
  const indices = new Map();
  if (manual) {
    for (const [key, title] of Object.entries(manual.columns)) {
      const found = cells.flatMap((v, i) => String(v ?? '').trim() === title ? [i] : []);
      if (!found.length) return null;
      if (found.length > 1) return { problem:'statement_header_ambiguous' };
      indices.set(key, found[0]);
    }
    return { indices, mapping:manual };
  }
  let ambiguous = false;
  for (const [i, cell] of cells.entries()) {
    const key = statementColumnKind(cell);
    if (!key) continue;
    if (indices.has(key)) ambiguous = true;
    indices.set(key, i);
  }
  if (!indices.has('date') || !['amount','signed','debit','credit'].some(k => indices.has(k))) return null;
  const split = indices.has('debit') && indices.has('credit');
  const directed = indices.has('amount') && indices.has('direction');
  const signed = indices.has('signed');
  if (ambiguous || Number(split) + Number(directed) + Number(signed) !== 1 ||
      (split && (indices.has('amount') || indices.has('direction') || indices.has('signed'))) ||
      (!split && (indices.has('debit') || indices.has('credit'))) ||
      (signed && (indices.has('amount') || indices.has('direction')))) {
    return { problem:'statement_header_ambiguous' };
  }
  if (signed) {
    indices.set('amount', indices.get('signed'));
    indices.delete('signed');
    indices.set('direction', cells.length);
  }
  const columns = Object.fromEntries([...indices.keys()].map(key => [key, key]));
  const mapping = normalizeMapping({
    columns, currency:'CNY', amountMode: split ? 'debit_credit' : 'amount_direction',
    directionLabels: directions, negativeAmount:signed ? 'reverse_direction' : 'reject',
    thousandsSeparator:',', allowCurrencySymbol:true,
  });
  return mapping.ok ? { indices, mapping:mapping.mapping, signed } : { problem:'statement_header_ambiguous' };
}

function normalizedDate(value) {
  const text = String(value ?? '').normalize('NFKC').trim();
  const match = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)?$/.exec(text);
  if (match) return [match[1], match[2].padStart(2,'0'), match[3].padStart(2,'0')].join('-');
  return parseDateByFormat(text, 'YYYYMMDD').date ?? text;
}

function looksLikeTransaction(cells) {
  const dateAt = cells.findIndex(value => /^\d{4}-\d{2}-\d{2}$/.test(normalizedDate(value)));
  return dateAt !== -1 && cells.some((value, i) => i !== dateAt &&
    /^[-+]?(?:[\d,]+)(?:\.\d{1,2})?$/.test(String(value ?? '').trim()));
}

const unitHeading = /^(?:(?:交易|原币|记账|记帐|结算|列报|计量|货币|收支|余额|借方|贷方|发生额|金额|收入|支出)*单位|金额币种|币种(?:代码)?|币别|(?:(?:reporting|transaction|settlement|original|amount|balance|debit|credit|monetary|measurement)\s+)*units?|currency(?:\s+code)?)$/iu;
const yuanUnit = /^(?:[元圆圓]|(?:人民[币幣]|CNY|RMB)(?:[元圆圓])?|(?:Chinese\s+)?yuan|renminbi)$/iu;
const measurementLabel = /单位|口径|计量|\b(?:units?|denomination)\b/iu;
const statedInYuan = value => yuanUnit.test(value) || statementConversionUnit(value) === 'CNY';
const requiresConversionValue = label => isStatementUnitLabel(label) && statementConversionUnit(label) === 'unsupported';
const unitValueInYuan = (label, value) => requiresConversionValue(label)
  ? statementConversionUnit(label + ': ' + value) === 'CNY' : statedInYuan(value);
const foreignOrScaled = /^(?:(?:人民币|CNY|RMB)?[十百千万亿]+元|外币|美元|美金|欧元|港[元币]|日[元圆]|英镑|[$€£₩₹])$/iu;
const foreignCurrencyCodes = new Set(Intl.supportedValuesOf('currency').filter(code => code !== 'CNY'));
function isUnitHeading(value) {
  if (isStatementUnitLabel(value)) return true;
  const parts = value.split(/[()[\]]/u).map(v => v.trim()).filter(Boolean);
  return parts.length > 0 && parts.every(part => {
    if (unitHeading.test(part) || statementColumnKind(part) === 'currency') return true;
    if (!statementUnitCells([part])[0]) return false;
    const refersToMoney = /金额|数额|数值|数据|报表|估值|标价|列示|清算|入账|余额|发生额|借方|贷方|收支|币别|货币|币种|\b(?:monetary|amount|banking|reporting|settlement|balance|figures?|values?)\b/iu.test(part);
    // “本表收支均以分为单位”是带值的声明。句末有没有句号都不能把它当作等待下一格的列名。
    return refersToMoney && /(?:单位|币种(?:代码)?|币别|货币(?:代码)?|\b(?:units?|currency(?:\s+code)?))$/iu.test(part)
      && !statementScaleNote(part);
  });
}
const currencyNameKey = value => unitText(value).toLowerCase().replace(/[\s.·’'\-]/gu, '');
const foreignCurrencyNames = new Set();
for (const locale of ['zh-CN','zh-TW','en']) {
  for (const style of ['long','short']) {
    const names = new Intl.DisplayNames(locale,{type:'currency',style});
    for (const code of foreignCurrencyCodes) foreignCurrencyNames.add(currencyNameKey(names.of(code)));
  }
}
const statementTitle = /交易(?:明细|明細|流水|清单|清單|记录|記錄)|(?:银行|銀行|账户|帳戶).{0,10}(?:明细|明細|流水|账单|帳單)|对账单|對賬單|结单|結單|(?:bank|account)\s+statement|transaction\s+(?:details?|history|statement)|account\s+activity/iu;
const minorUnit = /^(?:[分角厘毫]|cents?|fen|jiao|thousands?|millions?|billions?)$/iu;

function knownOtherUnit(value) {
  if (yuanUnit.test(value)) return false;
  return foreignOrScaled.test(value) || foreignCurrencyCodes.has(value) ||
    foreignCurrencyNames.has(currencyNameKey(value)) && !/^[a-z]{3}$/u.test(value);
}

const titleBrackets = new Map([['(',')'], ['[',']'], ['【','】'], ['〔','〕']]);
function titleAnnotations(value) {
  const notes = [], expected = [];
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (titleBrackets.has(char)) {
      if (!expected.length) start = i+1;
      expected.push(titleBrackets.get(char));
    } else if (expected.length && char === expected.at(-1)) {
      expected.pop();
      if (!expected.length) notes.push(value.slice(start,i).trim());
    }
  }
  if (expected.length) notes.push(value.slice(start).trim() || '?');
  return notes;
}

// 标题括注只有能解释为人民币元、日期、机构或版式才可略过。陌生币名、缩写或单位都须回看原件。
function unresolvedTitleNote(value, amountHeading = false) {
  if (!amountHeading && !statementTitle.test(value)) return false;
  for (const note of titleAnnotations(value)) {
    if (yuanUnit.test(note)) continue;
    if (amountHeading && /^(?:收入为正支出为负|借方|贷方|收方|付方|收入|支出)$/u.test(note)) continue;
    if (/^(?:电子版|電子版|打印版|原件|正本|副本|续页|續頁|含摘要|明细|明細|企业版|企業版|对公|對公|个人|個人|活期|定期|电子回单|電子回單|中国|中國|第[\d一二三四五六七八九十]+页|PDF|electronic copy|original|copy|continued|page\s+\d+)$/iu.test(note)) continue;
    if (/^(?:[\d年月日季度 ./~至—-]+|.{1,30}(?:分行|支行|公司))$/u.test(note)) continue;
    if (/^(?:账号|帐号|本方(?:银行)?账号|银行账户|户名|戶名|开户行|账期|期間|期间|account\s+(?:name|number|no\.?))\s*[:=]/iu.test(note)) continue;
    const declaration = /^(?:(?:金额|计量|货币)?单位|(?:交易)?币种|币别|currency(?:\s+code)?|ccy|units?)\s*(?:[:=为是]|\s)\s*(.+)$/iu.exec(note);
    if (declaration && yuanUnit.test(declaration[1].trim())) continue;
    return true;
  }
  return false;
}

function joinUnitParts(value) {
  // 保留币种后注明的实际单位，例如「人民币（万元）」不能在左括号处截成「人民币」。
  return value.replace(/(人民币[元圆]?|(?:CNY|RMB)[元圆]?|[元圆])\s*\(\s*([^()]+?)\s*\)/giu,
    (_, base, note) => yuanUnit.test(note.trim()) ? base : base + note)
    .replace(/(人民币|CNY|RMB)\s+((?:百万元|千万元|万元|千元|亿元|元|角|分))/giu, '$1$2');
}

// 页眉、封面、相邻字段和逐行账户列使用同一角色判定，不能把交易对手号认作本方银行账号。
const fieldLabel = value => unitText(value).replace(/[:=]$/u,'').trim();
// 对手的币种、金额和账号可与本方并排或分区印刷。保留原列号，只让整单和本方字段参与账务映射。
export function statementFields(row) {
  return row.fieldRoles ? row.cells.map((cell,i) =>
    row.fieldRoles[i] === 'other' || row.fieldRoles[i] === 'unclear' ? '' : cell) : row.cells;
}
function metadataHeading(value) {
  const label = fieldLabel(value);
  return Boolean(statementAccountRole(label)) || isUnitHeading(label) || statementColumnKind(label) ||
    /^(?:开户行|户名|账户名称|开户日期|客户编?号|客户名称|单位名称|税号|account name|bank name|customer (?:id|number))$/iu.test(label);
}

export function bankField(value) {
  const heading = statementColumnKind(value);
  if (heading) return heading;
  const role = statementAccountRole(value);
  if (role) return role+'-account';
  if (isUnitHeading(fieldLabel(value))) return 'unit-label';
  if (metadataHeading(value)) return 'metadata-label';
  // 单笔发生额、存款增减额与费用、税金、可用额度是不同的字段。陌生名称留待余额关系证明。
  const label = unitText(value).replace(/\s*[(\[][^()[\]]*[)\]]\s*$/u,'').trim();
  if (/费|佣金|税[额金款]|利息|利率|汇率|额度|积分|数量|单价|差价|折扣|冻结|可用|期初|上笔|上期|合计|累计|\b(?:fees?|commissions?|charges?|tax(?:es)?|interest|rates?|limits?|available|opening|previous|totals?|quantity|discount)\b/iu.test(label)) return 'ancillary-field';
  if (/^(?:本方|本户|本笔|本次|实际|实记|银行)*(?:收付|收支|发生|交易|动账)(?:金额|数额|数|额|款额)$/u.test(label)) return 'amount';
  if (/^(?:本方|本户|本笔|实际|存款)*(?:增加|收入|收款|存入)(?:额|数|数额|金额)?$/u.test(label)) return 'debit';
  if (/^(?:本方|本户|本笔|实际|存款)*(?:减少|支出|付款|支取)(?:额|数|数额|金额)?$/u.test(label)) return 'credit';
  if (/^(?:(?:银行存款)?借方(?:发生额|金额)?|debit(?: amount)?|incoming amount)$/iu.test(label)) return 'debit';
  if (/^(?:(?:银行存款)?贷方(?:发生额|金额)?|credit(?: amount)?|outgoing amount)$/iu.test(label)) return 'credit';
  if (/^(?:本方|本户|本笔|交易后|记账后|收付后|账户)*(?:结存余额|账面余额|结存额)$/u.test(label)) return 'balance';
}

// 先找原件表头的分组，再按计划的物理列验证。相邻的另一方可以使用相同的字段名。
export function scopedBankPlanHeader(table, header) {
  const position = table.rows.indexOf(header);
  const scoped = scopeStatementAccountFields(table, (cells,row) => row === header || layoutFor(cells), metadataHeading);
  return scoped.rows[position];
}

function unresolvedMoneyFields(cells, layout) {
  const unproved = [];
  for (const [field, index] of layout.indices) {
    if (!monetaryFields.includes(field)) continue;
    const role = bankField(cells[index]);
    const expected = layout.signed && field === 'amount' ? 'signed' : field;
    if (role && role !== expected) throw readPlanError('source_read_plan_field_conflict');
    if (!role) {
      if (cells.some((cell, i) => i !== index && bankField(cell) === expected))
        throw readPlanError('source_read_plan_field_conflict');
      unproved.push(field);
    }
  }
  if (unproved.length && (!layout.indices.has('balance') || unproved.includes('balance') &&
      unproved.some(field => field !== 'balance'))) throw readPlanError('source_read_plan_field_unproved');
  return unproved;
}

// 仅在字段名无法区分时，才凭连续逐笔的交易后余额取证。正序/倒序各自须从头到尾成立。
function balancesAgree(proof, rowAt, reverse) {
  const count = proof.rows.length;
  if (count < 2) return false;
  const demonstrated = new Set();
  let prior = rowAt(reverse ? count-1 : 0);
  if (!prior || prior.balanceCents === null) return false;
  for (let i = 1; i < count; i++) {
    const next = rowAt(reverse ? count-i-1 : i);
    if (!next || next.balanceCents === null || next.date < prior.date) return false;
    const movement = next.direction === 'inflow' ? next.amountCents : -next.amountCents;
    if (next.balanceCents - prior.balanceCents !== movement) return false;
    demonstrated.add(next.direction === 'inflow' ? 'debit' : 'credit');
    prior = next;
  }
  return proof.fields.every(field => field === 'amount' || field === 'balance' || demonstrated.has(field));
}

function proveMoneyFields(proof) {
  const agrees = rowAt => balancesAgree(proof,rowAt,false) || balancesAgree(proof,rowAt,true);
  if (!agrees(i => proof.rows[i].row)) throw readPlanError('source_read_plan_field_unproved');
  // 无期初余额时，正序首笔（倒序末笔）无法单由相邻余额证明。若另一列也能通过却给出不同账务结果，必须回看原件。
  for (const field of proof.fields) for (const [column,label] of proof.headers.entries()) {
    if (!label || bankField(label) || column === proof.indices.get(field)) continue;
    const indices = new Map(proof.indices);
    indices.set(field,column);
    let different = false;
    const alternative = i => {
      const {row,cells} = proof.rows[i];
      const other = normalizeBankRow({cells,headerIndex:indices,mapping:proof.mapping}).row;
      if (other && (other.amountCents !== row.amountCents || other.direction !== row.direction ||
          other.balanceCents !== row.balanceCents)) different = true;
      return other;
    };
    if (agrees(alternative) && different) throw readPlanError('source_read_plan_field_unproved');
  }
}

// 旧 CLI 的 --csv 接收首行表头和显式列名。只查同一原字节所载字段的含义，行级语法、去重和入库仍走原事务。
export function verifyMappedBankCsv(csvText, mapping) {
  const checked = normalizeMapping(mapping);
  if (!checked.ok) return [];
  const parsed = parseBankCsv(csvText,{ignoreBlankRows:checked.mapping.ignoreBlankRows});
  if (!parsed.ok) return [];
  const header = {cells:parsed.headers,location:{sheet:'CSV',row:1}};
  const scoped = scopedBankPlanHeader({rows:[header]},header);
  const cells = statementFields(scoped);
  const layout = layoutFor(parsed.headers,checked.mapping);
  if (!layout?.indices) return [];
  const columns = {...mapping.columns};
  for (const [field,index] of layout.indices) if (!cells[index]) {
    if (!['summary','refId'].includes(field)) throw readPlanError('source_read_plan_field_conflict');
    // 对方户名可由操作者用作本笔摘要。核本方时只去除该引用，原导入仍依其原映射取值。
    delete columns[field];
  }
  const rows = [header,...parsed.rows.map(item => ({cells:item.cells,location:{sheet:'CSV',row:item.lineNumber}}))];
  const evidence = projectStatementTables({tables:[{sheet:'CSV',rows}]},{headerRow:1,mapping:{...mapping,columns}});
  const issue = evidence.errors.find(item => ['statement_currency_or_unit_unsupported','statement_bank_account_unverified',
    'statement_header_ambiguous','statement_direction_conflict'].includes(item.code));
  if (issue) throw statementError(issue.code,'原件的账号、币种、计量或收付栏与所选流水不符。',issue.location);
  return evidence.accountNumbers;
}

// 标签右侧可有合并产生的空格。遇到另一方的首个实值即停，不能越过它认领更远的字段。
function nextFilledColumn(cells, index) {
  let next = index + 1;
  while (next < cells.length && !unitText(cells[next])) next++;
  return next;
}

function observeAccount(value, numeric, location, accounts, errors) {
  if (!String(value ?? '').trim()) return;
  const digest = numeric ? null : statementAccountDigest(value);
  if (!digest) {
    errors.push({code:'statement_bank_account_unverified', location});
  } else if (!accounts.has(digest)) {
    accounts.set(digest, {digest, location});
  }
}

function transactionAccountRoles(row) {
  const ranges = [...(row.accountHeaderRanges ?? [])];
  for (const [first,cell] of (row.accountLabels ?? row.cells).entries()) {
    if (row.accountHeaderAnchors?.has(first)) continue;
    const role = statementAccountRole(cell);
    const last = row.mergedColumnEnds?.[first] ?? first;
    if (role && (role === 'own' || row.location.sheet !== undefined)) ranges.push({first,last,role});
    else if (row.location.sheet !== undefined && unitText(row.cells[first])) ranges.push({first,last,role:'field'});
  }
  return ranges.some(range => range.role !== 'field') ? ranges.sort((a,b) => a.first-b.first) : [];
}

// 按原值覆盖的列核账号。一个原值同时落在本方账号与流水号等独立字段时，也无法单独证明本方号。
function transactionAccounts(row, ranges, accounts, errors) {
  if (!ranges.length) return;
  let cursor = 0;
  for (const [first,value] of row.cells.entries()) {
    if (!unitText(value)) continue;
    const last = row.mergedColumnEnds?.[first] ?? first;
    while (cursor < ranges.length && ranges[cursor].last < first) cursor++;
    let role, hasOtherField = false;
    for (let i = cursor; i < ranges.length && ranges[i].first <= last; i++) {
      const span = ranges[i];
      if (span.last < first) continue;
      if (span.role === 'field') hasOtherField = true;
      else if (role && role !== span.role) role = 'unclear';
      else role = span.role;
    }
    if (role === 'unclear' || role === 'own' && hasOtherField) errors.push({code:'statement_bank_account_unverified',location:row.location});
    else if (role === 'own') observeAccount(value,row.numericColumns?.includes(first),row.location,accounts,errors);
  }
}

function headerAccounts(row, isTableHeader, accounts, errors) {
  if (!isTableHeader) for (const field of row.precedingAccounts ?? []) {
    if (field.role === 'own') observeAccount(field.value, field.numeric, field.location, accounts, errors);
    else errors.push({code:'statement_bank_account_unverified', location:field.location});
  }
  for (const [i, original] of (row.accountLabels ?? row.cells).entries()) {
    if (row.accountHeaderAnchors?.has(i)) continue;
    const role = statementAccountRole(original);
    for (const field of statementAccountDeclarations(original)) {
      if (field.role === 'own') observeAccount(field.value, false, row.location, accounts, errors);
      else if (field.role === 'unclear') errors.push({code:'statement_bank_account_unverified', location:row.location});
    }
    if (role === 'unclear') errors.push({code:'statement_bank_account_unverified', location:row.location});
    if (isTableHeader || role !== 'own') continue;
    const merged = row.mergedAccountNeighbors?.[i];
    if (merged) {
      for (const field of merged) {
        if (field.role === 'other' || field.role === 'unclear') errors.push({code:'statement_bank_account_unverified',location:field.location});
        else observeAccount(field.value, field.numeric, field.location, accounts, errors);
      }
    } else if (!metadataHeading(row.cells[i+1])) {
      observeAccount(row.cells[i+1], row.numericColumns?.includes(i+1), row.location, accounts, errors);
    }
  }
}

// 没有声明时保留空值，直到本机操作者补核。列映射的默认 CNY 只用于预览数值。
function declaredUnit(row, header = false) {
  const fields = statementFields(row);
  const values = statementUnitCells(fields).map(value => joinUnitParts(statementUnitContextText(value)));
  if (row.fieldRoles?.some((role,index) => {
    if (role !== 'unclear') return false;
    const cell = fieldLabel(row.cells[index]);
    return isUnitHeading(cell) || Boolean(statementScaleNote(cell) || statementTitleUnit(cell)) ||
      /(?:单位|币种|币别|货币|\b(?:unit|currency|ccy)\b)\s*[:=]/iu.test(cell);
  })) return 'unsupported';
  let unit;
  // 单位可能印在标题括号里，也可能单列在页眉。表头的「币种」列名不能把旁边的「余额」误作币种。
  for (const [i, value] of values.entries()) {
    if (isUnitHeading(value.replace(/[:=]$/u, '').trim())) {
      // 跨合并空格取最近实值。若最近实值属于另一方，不能越过去再借其他格作证。
      const nextIndex = nextFilledColumn(row.cells,i);
      const next = !header && values[nextIndex];
      if (next && !metadataHeading(next)) {
        if (!unitValueInYuan(fieldLabel(value),next)) return 'unsupported';
        unit = 'CNY';
      }
      continue;
    }
    // 银行账号字段可附同义外文翻译；只有结单标题才从标题括注判断计量。
    const accountRole = statementAccountRole(value);
    const accountField = accountRole === 'own' || accountRole === 'other';
    const titleUnit = accountField ? undefined : statementTitleUnit(value);
    const measurement = statementScaleNote(value);
    if (titleUnit === 'unsupported' || measurement === 'unsupported') return 'unsupported';
    if (titleUnit === 'CNY' || measurement === 'CNY') unit = 'CNY';
    // 标题中的独立标记（例如「交易明细（万元）」）与单列声明具有相同效力。
    const parts = value.split(/[\s()[\]{}:,;、|/·—–-]+/u);
    const unknownTitle = !accountField && unresolvedTitleNote(value);
    if (parts.some(knownOtherUnit) || unknownTitle || (!header && minorUnit.test(value))) return 'unsupported';
    const title = statementTitle.exec(value);
    if (title) {
      const suffix = value.slice(title.index + title[0].length).replace(/^[\s:/·—–-]+/u, '').trim();
      if (knownOtherUnit(suffix) || (/^[a-z]{3}$/iu.test(suffix) && foreignCurrencyCodes.has(suffix.toUpperCase())) || minorUnit.test(suffix) ||
          (!yuanUnit.test(suffix) && /^[\p{Script=Han}]{1,8}[元圆圓币幣]$/u.test(suffix))) return 'unsupported';
      if (yuanUnit.test(suffix) || titleAnnotations(suffix).some(note => yuanUnit.test(note))) unit = 'CNY';
    }
    if (statementConversionUnit(value) === 'CNY') {
      unit = 'CNY';
      continue;
    }
    const declarations = value.matchAll(/(?:(?:金额|计量)单位|货币(?:单位|代码)?|金额币种|(?:交易)?币种(?:代码)?|币别|(?:^|[\s(,;、])单位|\bcurrency(?:\s+code)?|\bccy|\b(?:amount\s+)?units?)(?:\s*[:=为是]\s*|\s+|(?=人民币|[十百千万亿元角分]|[A-Z]{3}\b))[(\[]*\s*([^\s()[\],;、]+)/giu);
    for (const match of declarations) {
      const declared = match[1];
      if (!yuanUnit.test(declared)) return 'unsupported';
      const subject = value.slice(0,match.index).split(/[(\[,:;|、/]/u).at(-1).trim();
      if (!subject || /^(?:本方|本户|本账户|账户|本币|交易|结算|记账|余额|account|transaction|settlement)$/iu.test(subject)
          || statementTitle.test(subject)) unit = 'CNY';
    }
  }
  return unit;
}

function incompatibleAmountHeading(cells, indices) {
  const mapped = new Set(monetaryFields.map(field => indices?.get(field)));
  return cells.some((cell,index) => {
    const label = unitText(cell);
    const base = label.split(/[(\[]/u,1)[0];
    if (!mapped.has(index) && !monetaryFields.includes(statementColumnKind(base))) return false;
    return unresolvedTitleNote(label, true) || hasUnsupportedMoneyUnit(label,'money') ||
      /[百千万亿]元|外币|美元|美金|欧元|港[元币]|日[元圆]|英镑|\b(?:USD|EUR|HKD|JPY|GBP)\b|[$€£]|[(/\[]\s*[分角]\s*[)\]]?$/iu.test(label);
  });
}

const canonicalHeaders = ['date','direction','amount','refId','summary','balance','currency'];
const canonicalMapping = {
  columns:Object.fromEntries(canonicalHeaders.map(key => [key,key])), amountMode:'amount_direction',
  directionLabels:{ inflow:['inflow'], outflow:['outflow'] }, currency:'CNY', dateFormat:'YYYY-MM-DD',
};
const csvLine = cells => cells.map(v => '"' + String(v ?? '').replaceAll('"','""') + '"').join(',');
const canonicalLine = row => csvLine([row.date, row.direction, formatCents(row.amountCents), row.refId, row.summary,
  row.balanceCents === null ? '' : formatCents(row.balanceCents), row.currency]);

const amountKey = (location, field) => [location.page,location.line,field].join('/');
function checkOcrAmounts(cells, indices, location, verified, errors) {
  if (!location.ocr) return location;
  const checked = [];
  for (const field of ['debit','credit','amount','balance']) {
    const index = indices.get(field);
    if (index === undefined) continue;
    const text = String(cells[index] ?? '').trim().replace(/^(?:CNY|RMB|CN¥|￥|¥)\s*/i,'');
    // 9327 和被 OCR 分开的「93 27」都可能漏读了 93.27 的点，须回原图确认。
    const integerOrTenths = /^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d?)?$/.test(text);
    const splitDigits = /^[+-]?\d+(?: +\d+)+(?:\.\d*)?$/.test(text);
    if (text.length > 32 || !(integerOrTenths || splitDigits)) continue;
    const observed = text;
    if (field !== 'balance' && !/[1-9]/.test(observed)) continue;
    const value = verified.get(amountKey(location,field));
    if (value === undefined) {
      errors.push({code:'statement_ocr_amount_review', location, field, observed});
    } else {
      if (!/^[+-]?\d{1,12}\.\d{2}$/.test(value)) throw statementError('statement_amount_invalid','请按原件以元输入金额并保留两位小数。');
      cells[index] = value;
      checked.push({field, observed, confirmed:value});
    }
  }
  return checked.length ? {...location, verifiedAmounts:checked} : location;
}

/** 仅跳过明确标为页码或合计的非交易行。其他无法解释的行进入预检错误。 */
function isFooter(cells) {
  const values = cells.map(v => String(v ?? '').trim()).filter(Boolean);
  if (!values.length) return true;
  if (values.length === 1 && /^(?:第\s*\d+\s*页(?:\s*[/共]\s*\d+\s*页?)?|page\s+\d+(?:\s*(?:of|\/)\s*\d+)?)$/i.test(values[0])) return true;
  return /^(?:本页合计|本期合计|合计|小计|总计|total|subtotal)[:：]?$/i.test(values[0]) &&
    values.slice(1).every(v => /^[-+¥￥,.\d ]+$/.test(v));
}

function annotateStatement(tables, {headerRow,plannedColumns,pairOrders,readPlan,sheet}, manual) {
  function findLayout(cells) {
    if (plannedColumns && Object.values(plannedColumns).every(name => cells.includes(name))) {
      const canonical = [...cells];
      for (const [field,name] of Object.entries(plannedColumns)) {
        if (cells.indexOf(name) !== cells.lastIndexOf(name)) return {problem:'statement_header_ambiguous'};
        canonical[cells.indexOf(name)] = labels[field][0];
      }
      return layoutFor(canonical);
    }
    return layoutFor(cells,manual);
  }
  return tables.map((original,index) => {
    const otherSheet = sheet !== undefined && sheet !== original.sheet;
    const matchHeader = fields => findLayout(fields) || (otherSheet && layoutFor(fields));
    const t = scopeStatementAccountFields(original, (_cells,row) => matchHeader(statementFields(row)), metadataHeading, pairOrders?.get(index+1));
    const headers = new Map();
    t.rows.forEach((row, i) => {
      if (!otherSheet && headerRow !== undefined && row.location.row !== headerRow) return;
      const fields = statementFields(row);
      const layout = matchHeader(fields);
      if (layout) {
        if (row.fieldRoles?.some((role, index) => role === 'unclear' && (
          monetaryFields.includes(statementColumnKind(unitText(row.cells[index]).split(/[([]/u,1)[0])) ||
          monetaryFields.some(field => manual?.columns[field] === row.cells[index])
        ))) layout.problem = 'statement_header_ambiguous';
        layout.unitColumns = fields.flatMap((cell, index) => isUnitHeading(unitText(cell).split(/[([]/u,1)[0].trim()) ? [index] : []);
        layout.measurementColumns = layout.unitColumns.filter(index => measurementLabel.test(unitText(fields[index])));
        layout.conversionColumns = layout.unitColumns.flatMap(index => {
          const label = fieldLabel(fields[index]);
          return requiresConversionValue(label) ? [[index,label]] : [];
        });
        layout.accountRoles = transactionAccountRoles(row);
        layout.directionColumns = fields.flatMap((cell, index) => statementColumnKind(cell) === 'direction' ? [index] : []);
        headers.set(i, layout);
      }
    });
    if (readPlan?.columns && readPlan.table === index+1) {
      const target = t.rows.findIndex(row => !row.carriedHeader && (row.location.row ?? row.location.line) === readPlan.headerRow);
      const layout = headers.get(target);
      if (!layout || layout.problem || Object.entries(readPlan.columns).some(([field,column]) =>
        layout.indices.get(field === 'signed' ? 'amount' : field) !== column-1)) throw readPlanError('source_read_plan_field_conflict');
    }
    return { ...t, headers };
  });
}

export function projectStatementTables({ tables, issues = [] }, options = {}, verified = new Map()) {
  const {period,mapping,sheet} = options;
  const locations = [], lines = [csvLine(canonicalHeaders)];
  const accounts = new Map();
  const moneyProofs = [];
  let documentUnit, measurementLocation, firstRowUnit, firstRowMeasurement;
  let missingRowUnit = false, allRowsHaveMeasurement = true;
  let manual;
  if (mapping !== undefined) {
    const checked = normalizeMapping(mapping);
    if (!checked.ok) throw statementError('statement_mapping_invalid', '请检查银行列映射。', checked.errors);
    manual = checked.mapping;
  }
  const annotated = annotateStatement(tables,options,manual);
  const selected = sheet === undefined ? annotated : annotated.filter(t => t.sheet === sheet);
  if (sheet !== undefined && !selected.length) throw statementError('statement_sheet_missing', '找不到指定的银行工作表。');
  const sheets = selected.filter(t => t.sheet !== undefined && t.headers.size);
  const possibleDetail = t => t.sheet !== undefined &&
    (t.headers.size || t.rows.some(row => looksLikeTransaction(row.cells)) ||
      (issues.some(issue => issue.location?.sheet === t.sheet) &&
       t.rows.some(row => row.cells.some(v => /^\d{4}-\d{2}-\d{2}$/.test(normalizedDate(v))))));
  const possibleSheets = selected.filter(possibleDetail);
  if (possibleSheets.length > 1) throw statementError('statement_sheet_ambiguous', '多个工作表可能含有银行流水，请用 --sheet 选择。', { sheets:possibleSheets.map(t => t.sheet) });
  const activeTables = sheets.length ? sheets : selected;
  const activeNames = new Set(activeTables.map(t => t.sheet));
  const included = annotated.filter(t => activeNames.has(t.sheet) || !t.headers.size);
  const evidenceNames = new Set(included.map(t => t.sheet));
  const errors = issues.filter(issue => issue.location?.sheet === undefined || evidenceNames.has(issue.location.sheet));
  const invalidUnitLocations = new Set();
  function rejectUnitAt(location) {
    // 纵排的换算值既能从标签下方读到，也会作为独立行读到。
    if (!invalidUnitLocations.has(location)) errors.push({code:'statement_currency_or_unit_unsupported', location});
    invalidUnitLocations.add(location);
  }
  // 原件同时注明“币种：人民币”和“金额单位：元”时，回执应优先指向实际计量格。
  function recordUnit(location, cells) {
    documentUnit ??= location;
    if (measurementLocation) return;
    const measured = statementUnitCells(cells).map(statementUnitContextText).some(value => {
      const scaleField = measurementLabel.test(value);
      if (isUnitHeading(fieldLabel(value))) return scaleField;
      return (scaleField || /金额|余额|数值|发生额|\b(?:amounts?|balances?|figures?|values?)\b/iu.test(value))
        && statementScaleNote(value) === 'CNY';
    });
    if (measured) measurementLocation = location;
  }
  function inspectMetadata(row, below) {
    headerAccounts(row, false, accounts, errors);
    const fields = statementFields(row);
    const unit = declaredUnit(row);
    if (unit === 'CNY') recordUnit(row.location, fields);
    let invalid = unit === 'unsupported';
    if (invalid) rejectUnitAt(row.location);
    // 金额单位和账号既可能写在标签右侧，也可能在同一列的下一行。交易表头不充当标签值。
    const here = row.location, next = below?.location;
    const adjacent = next && ((here.row !== undefined && here.sheet === next.sheet && here.row+1 === next.row) ||
      (here.line !== undefined && here.page === next.page && here.line+1 === next.line));
    const belowFields = adjacent ? statementFields(below) : [];
    for (const [column, cell] of fields.entries()) {
      const label = fieldLabel(cell);
      const right = fields[nextFilledColumn(row.cells,column)];
      if (unitText(right) && !metadataHeading(right)) continue;
      const value = belowFields[column];
      if (!unitText(value) || metadataHeading(value)) {
        if (requiresConversionValue(label)) {
          invalid = true;
          rejectUnitAt(here);
        }
        continue;
      }
      if (!row.accountHeaderAnchors?.has(column) && !row.mergedAccountNeighbors?.[column] && statementAccountRole(row.accountLabels?.[column] ?? label) === 'own') {
        observeAccount(value, below.numericColumns?.includes(column), next, accounts, errors);
      }
      if (isUnitHeading(label)) {
        if (unitValueInYuan(label,joinUnitParts(unitText(value)))) recordUnit(next, [label]);
        else {
          invalid = true;
          rejectUnitAt(next);
        }
      }
    }
    return invalid;
  }
  let coverUnitInvalid = false;
  const sheetNameRow = table => ({cells:[table.sheet], location:{sheet:table.sheet, section:'sheetName'}});
  // 选明细表只限定交易来源。没有交易的首页、说明页仍可声明整份结单的本方账号和单位。
  for (const table of annotated) {
    if (table.sheet === undefined || activeNames.has(table.sheet) || table.headers.size) continue;
    if (issues.some(issue => issue.location?.sheet === table.sheet)) coverUnitInvalid = true;
    const cover = [sheetNameRow(table), ...(table.metadata ?? []), ...table.rows];
    for (const [i,row] of cover.entries()) if (inspectMetadata(row,cover[i+1])) coverUnitInvalid = true;
  }
  for (const table of activeTables) {
    let layout;
    const firstHeaderRow = table.rows[table.headers.keys().next().value]?.location.row;
    let titleUnitInvalid = coverUnitInvalid || (firstHeaderRow !== undefined && issues.some(issue =>
      issue.location?.sheet === table.sheet && issue.location.row <= firstHeaderRow));
    let headerUnitInvalid = false;
    if (table.sheet !== undefined && inspectMetadata(sheetNameRow(table))) titleUnitInvalid = true;
    for (const [i,row] of (table.metadata ?? []).entries()) {
      if (inspectMetadata(row,table.metadata[i+1])) titleUnitInvalid = true;
    }
    // 尾注可以限定前面的所有金额。先核对整张表的说明；有日期或数值列的交易行仍按原行核实。
    const notes = new Set();
    let firstDetailColumn;
    for (const [i,row] of table.rows.entries()) {
      if (table.headers.has(i)) {
        const indices = table.headers.get(i).indices;
        firstDetailColumn = indices?.size ? Math.min(...indices.values()) : 0;
        continue;
      }
      const values = row.cells.map(unitText), textCells = values.filter(Boolean);
      if (!textCells.length || row.numericColumns?.length ||
          textCells.some(cell => /^[+\-¥￥(]?\s*\d/u.test(cell)) && !textCells.some(cell => statementConversionUnit(cell))) continue;
      // 流水号或摘要栏残留的单格内容仍属交易，不能替整张表声明单位或被当作页脚跳过。
      const left = values.findIndex(Boolean);
      if (firstDetailColumn !== undefined && left > firstDetailColumn) continue;
      const unitLabel = table.page === undefined && isUnitHeading(fieldLabel(textCells[0]));
      const dedicatedNote = table.page === undefined
        ? textCells.length === 1 || (textCells.length === 2 && /^(?:说明|备注|附注|注|notes?|remarks?)[:：]?$/iu.test(textCells[0]))
        : row.cells.length === 1 && textCells.length === 1 && (!/\d/u.test(textCells[0]) || Boolean(statementConversionUnit(textCells[0])));
      if ((!unitLabel && dedicatedNote && textCells.some(cell => statementScaleNote(cell))) || (unitLabel && textCells.length === 2)) {
        notes.add(i);
        if (inspectMetadata(row)) titleUnitInvalid = true;
      } else if (unitLabel && textCells.length === 1 && firstDetailColumn !== undefined) {
        const below = table.rows[i+1];
        const value = unitText(below?.cells[left]);
        if (value && !metadataHeading(value) && below.location.row === row.location.row+1 &&
            below.cells.filter(cell => unitText(cell)).length === 1 && (!/\d/u.test(value) || Boolean(statementConversionUnit(value)))) {
          notes.add(i);
          notes.add(i+1);
          if (inspectMetadata(row,below)) titleUnitInvalid = true;
        } else if (requiresConversionValue(fieldLabel(textCells[0]))) {
          notes.add(i);
          if (inspectMetadata(row)) titleUnitInvalid = true;
        }
      }
    }
    if (!table.headers.size) {
      errors.push({ code:'statement_header_missing', location:table.sheet !== undefined ? {sheet:table.sheet} : {page:table.page} });
      continue;
    }
    for (const [i, row] of table.rows.entries()) {
      if (notes.has(i)) continue;
      if (table.headers.has(i)) {
        layout = table.headers.get(i);
        headerAccounts(row, true, accounts, errors);
        if (layout.problem) errors.push({ code:layout.problem, location:row.location });
        const fields = statementFields(row);
        const headerUnit = declaredUnit(row, true);
        layout.unitLocation = headerUnit === 'CNY' ? row.location : undefined;
        layout.yuanHeaders = fields.map(label => titleAnnotations(unitText(label)).some(note => yuanUnit.test(note)));
        layout.headerLocation = row.location;
        headerUnitInvalid = headerUnit === 'unsupported' || incompatibleAmountHeading(fields, layout.indices);
        if (headerUnitInvalid) errors.push({code:'statement_currency_or_unit_unsupported', location:row.location});
        if (!layout.problem && !headerUnitInvalid && (manual || options.plannedColumns)) {
          const fieldsToProve = unresolvedMoneyFields(fields,layout);
          if (fieldsToProve.length) {
            layout.moneyProof = {fields:fieldsToProve, headers:fields, indices:layout.indices, mapping:layout.mapping, rows:[]};
            moneyProofs.push(layout.moneyProof);
          }
        }
        continue;
      }
      // 重复表头上方也可能印有跨行列名。若同一原行有交易日期或金额，仍按交易解析，不能把它当作表头略过。
      const upperHeader = row.accountHeaderFor !== undefined && table.headers.has(row.accountHeaderFor) &&
        !row.numericColumns?.length && !row.cells.some(cell => /^\d{4}-\d{2}-\d{2}$/u.test(normalizedDate(cell))) &&
        !monetaryFields.some(field => /^[+\-(¥￥]?[\d.,]/u.test(unitText(row.cells[layout?.indices?.get(field)])));
      if (!layout || upperHeader) {
        if (inspectMetadata(row,table.headers.has(i+1) ? undefined : table.rows[i+1])) titleUnitInvalid = true;
        // 页眉可包含打印日期。若页眉区出现独立交易日期和金额，必须人工复核。
        if (looksLikeTransaction(row.cells)) {
          errors.push({code:'statement_row_before_header', location:row.location});
        }
        continue;
      }
      if (titleUnitInvalid || headerUnitInvalid || layout.problem || isFooter(row.cells)) continue;
      const cells = [...row.cells];
      transactionAccounts(row,layout.accountRoles,accounts,errors);
      const units = layout.unitColumns.map(index => joinUnitParts(unitText(cells[index]))).filter(Boolean);
      if (units.some(unit => !statedInYuan(unit)) ||
          layout.conversionColumns.some(([index,label]) => statementConversionUnit(label + ': ' + unitText(cells[index])) !== 'CNY')) {
        errors.push({code:'statement_currency_or_unit_unsupported', field:'currency', location:row.location});
        continue;
      }
      const {indices} = layout;
      const dateIndex = indices.get('date');
      const rawDate = String(cells[dateIndex] ?? '');
      if (row.numericColumns?.includes(dateIndex) && !/^\d{4}-\d{2}-\d{2}$/.test(rawDate) &&
          !(manual?.dateFormat === 'YYYYMMDD' && /^\d{8}$/.test(rawDate))) {
        errors.push({code:'statement_excel_date_format', field:'date', location:row.location});
        continue;
      }
      const wrongUnit = ['debit','credit','amount','balance'].find(field =>
        indices.has(field) && row.nonMoneyColumns?.includes(indices.get(field)));
      if (wrongUnit) {
        errors.push({code:'statement_excel_amount_format', field:wrongUnit, location:row.location});
        continue;
      }
      if (layout.signed) cells[indices.get('direction')] = 'inflow';
      if (!manual) cells[dateIndex] = normalizedDate(cells[dateIndex]);
      if (indices.has('refId') && row.numericColumns?.includes(indices.get('refId'))) {
        errors.push({code:'statement_numeric_reference', field:'refId', location:row.location});
        continue;
      }
      if (indices.has('currency')) {
        const n = indices.get('currency');
        const original = joinUnitParts(unitText(cells[n]));
        if (yuanUnit.test(original)) units.push(original);
        if (!original || yuanUnit.test(original)) cells[n] = 'CNY';
      }
      const priorErrors = errors.length;
      const location = checkOcrAmounts(cells, indices, row.location, verified, errors);
      const normalized = normalizeBankRow({ cells, headerIndex:indices, mapping:layout.mapping, period });
      if (!normalized.ok) {
        const pendingFields = new Set(errors.slice(priorErrors).map(error => error.field));
        for (const {field, code} of normalized.errors) {
          if (!pendingFields.has(field)) errors.push({field, code, location:row.location});
        }
        continue;
      }
      if (errors.length !== priorErrors) continue;
      if (layout.mapping.amountMode === 'debit_credit' && layout.directionColumns.some(index => {
        const declared = unitText(cells[index]).toLowerCase();
        return declared && !directions[normalized.row.direction].includes(declared);
      })) {
        errors.push({code:'statement_direction_conflict', field:'direction', location:row.location});
        continue;
      }
      layout.moneyProof?.rows.push({row:normalized.row,cells});
      const moneyColumns = ['amount','debit','credit','balance'].map(field => indices.get(field))
        .filter(index => index !== undefined && unitText(row.cells[index]));
      let rowMeasurement;
      if (moneyColumns.length && moneyColumns.every(index => layout.yuanHeaders[index])) rowMeasurement = layout.headerLocation;
      else if (layout.measurementColumns.some(index => unitText(row.cells[index])) ||
          moneyColumns.length && moneyColumns.every(index => layout.yuanHeaders[index] ||
            row.yuanColumns?.includes(index) || /^(?:CNY|RMB|CN¥|人民币|人民幣)\s*[+-]?\d/iu.test(unitText(row.cells[index])))) rowMeasurement = row.location;
      if (rowMeasurement) firstRowMeasurement ??= rowMeasurement;
      else allRowsHaveMeasurement = false;
      const rowUnit = rowMeasurement ?? layout.unitLocation ?? (units.length ? row.location : undefined);
      if (rowUnit) firstRowUnit ??= rowUnit;
      else missingRowUnit = true;
      locations.push(location);
      lines.push(canonicalLine(normalized.row));
      if (locations.length > BANK_CSV_LIMITS.maxRows) throw statementError('statement_row_limit', '单次导入的流水行数过多。');
    }
  }
  if (!locations.length && !errors.length) errors.push({code:'statement_no_transactions'});
  if (!errors.length) for (const proof of moneyProofs) proveMoneyFields(proof);
  // 每笔都印有计量依据时，回执优先指向金额表头或第一笔的实际单位，部分行的单位不能证明整张结单。
  const detailMeasurement = allRowsHaveMeasurement ? firstRowMeasurement : undefined;
  const unitLocation = measurementLocation ?? detailMeasurement ?? documentUnit ?? (missingRowUnit ? undefined : firstRowUnit);
  return { csvText:lines.join('\n'), mapping:canonicalMapping, locations, errors, accountNumbers:[...accounts.values()], unitLocation };
}

async function readStatementLayout(source, options) {
  if (!Buffer.isBuffer(source.bytes) || !source.bytes.length || source.bytes.length > maxOriginalBytes) {
    throw statementError('statement_file_size_invalid', '请选择非空且不超过 24 MiB 的原件。');
  }
  const sha256 = createHash('sha256').update(source.bytes).digest('hex');
  if (source.sha256 !== undefined && source.sha256 !== sha256) {
    throw statementError('statement_file_changed', '原件字节与所选文件摘要不一致。');
  }
  const excel = excelTypes.has(source.extension), visual = visualTypes.has(source.extension), csv = source.extension === '.csv';
  if (!excel && !visual && !csv) throw statementError('statement_format_unsupported','无法读取这种银行原件格式。');
  if (!excel && (options.sheet !== undefined || options.headerRow !== undefined)) {
    throw statementError('statement_excel_option', '--sheet 和 --header-row 仅适用于 Excel。');
  }
  const plan = options.readPlan;
  if (plan !== undefined) {
    validateReadPlan(plan,{kind:'bank',sha256});
    if (options.mapping !== undefined || options.headerRow !== undefined) throw readPlanError();
  }
  let parsed;
  const readVisual = visual && (await import('./bank-statement-visual.mjs')).readBankVisualTables;
  if (excel) {
    const {readBankExcelTables} = await import('./bank-statement-excel.mjs');
    parsed = await readBankExcelTables(source.bytes, source.extension);
  }
  else if (visual) parsed = readVisual(source.bytes, source.extension, options);
  else {
    let text;
    try { text = new TextDecoder('utf-8',{fatal:true}).decode(source.bytes); }
    catch { throw statementError('statement_csv_invalid','请使用可读的 UTF-8 CSV 原件。'); }
    const result = readCsvRecords(text);
    if (result.errors.length) throw statementError('statement_csv_invalid','请核对 CSV 原件的引号、表头和行列数。');
    const rows = result.records.filter(row => row.cells.some(cell => cell.trim())).map(row =>
      ({cells:row.cells,location:{sheet:'CSV',row:row.line}}));
    parsed = {tables:[{sheet:'CSV',rows}],issues:[]};
  }
  let plannedColumns;
  if (plan?.columns) {
    const resolveColumns = () => {
      const original = readPlanRow(parsed.tables,plan);
      const scoped = scopedBankPlanHeader(parsed.tables[plan.table-1],original);
      return readPlanColumns(plan,statementFields(scoped),{fields:Object.keys(labels),required:['date'],classify:bankField});
    };
    plannedColumns = resolveColumns();
    if (plannedColumns.signed && bankField(plannedColumns.signed) !== 'signed')
      throw readPlanError('source_read_plan_field_unproved');
    if (options.sheet !== undefined && parsed.tables[plan.table-1].sheet !== options.sheet) throw readPlanError();
    if (visual) {
      parsed = readVisual(source.bytes, source.extension, {columns:plannedColumns});
      if (JSON.stringify(resolveColumns()) !== JSON.stringify(plannedColumns)) throw readPlanError('source_read_plan_header_ambiguous');
    }
    const canonical = Object.keys(plannedColumns).map(field => labels[field][0]);
    const layout = layoutFor(canonical);
    if (!layout || layout.problem) throw readPlanError('source_read_plan_columns_invalid');
  }
  const pairOrders = new Map();
  for (const entry of plan?.pairs ?? []) {
    if (entry.table > parsed.tables.length) throw readPlanError();
    if (!pairOrders.has(entry.table)) pairOrders.set(entry.table,new Map());
    pairOrders.get(entry.table).set(entry.row,entry.order);
  }
  return {parsed,sha256,projectionOptions:{...options,plannedColumns,pairOrders}};
}

export async function inspectBankSource(source, {offset,limit,readPlan} = {}) {
  const {parsed,sha256,projectionOptions} = await readStatementLayout(source,{readPlan});
  if (readPlan?.columns) {
    const sheet = parsed.tables[readPlan.table-1].sheet;
    projectStatementTables(parsed,{...projectionOptions,sheet});
  } else if (readPlan) annotateStatement(parsed.tables,projectionOptions);
  return {...describeReadLayout(parsed.tables,{kind:'bank',sha256,classify:bankField,offset,limit}),
    readerIssues:[...new Set(parsed.issues.map(issue => issue.code))], ...(readPlan && {planValidated:true})};
}

export async function extractBankStatement(source, options = {}, readAmounts) {
  const {parsed,sha256,projectionOptions} = await readStatementLayout(source,options);
  let projection = projectStatementTables(parsed, projectionOptions);
  if (readAmounts && projection.errors.length && projection.errors.every(issue => issue.code === 'statement_ocr_amount_review')) {
    const values = await readAmounts(projection.errors);
    if (!Array.isArray(values) || values.length !== projection.errors.length) throw statementError('statement_cancelled','本次金额尚未人工核实。');
    const verified = new Map(projection.errors.map((issue,i) => [amountKey(issue.location,issue.field),values[i]]));
    projection = projectStatementTables(parsed, projectionOptions, verified);
  }
  const {csvText, mapping, locations, errors, accountNumbers, unitLocation} = projection;
  const format = source.extension === '.jpeg' ? 'jpg' : source.extension.slice(1);
  return { csvText, mapping, errors, ...(options.readPlan?.columns && {readFields:projectionOptions.plannedColumns}),
    statement:{sha256, format, locations, ...(accountNumbers.length && {accountNumbers}), ...(unitLocation && {unitLocation})} };
}
